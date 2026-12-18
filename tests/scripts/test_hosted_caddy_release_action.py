"""Inert release-order and failure controls; no network or Docker."""
from pathlib import Path
from contextlib import redirect_stderr
from io import StringIO
import sys
import unittest
from unittest.mock import Mock, patch

SCRIPTS = Path(__file__).resolve().parents[2] / 'scripts'
sys.path.insert(0, str(SCRIPTS / 'hosted-deploy'))
sys.path.insert(0, str(SCRIPTS))
import caddy_release_action as release
from caddy_control_failure import ControlFailure


def curl_failure(status=35, cleaned=True):
    failure = ControlFailure(exit_code=status, stderr=b'curl: TLS alert 80: internal error\n',
                             elapsed=0.05, timeout=15, reason=None)
    failure.diagnostic.update(cleanup_confirmed=cleaned, cleanup_exit_code=status)
    return failure


class ReleaseActionTests(unittest.TestCase):
    def setUp(self):
        self.value = {'token': 'a' * 32, 'instance': 'site'}
        self.control = {'phase': 'accepted'}
        self.state = {'pending': {'control': self.control}}
        self.pending = self.state['pending']
        self.session = Mock()
        self.session.identity = {'pid': 123}

    def failed_release(self, stop_error=None):
        if stop_error:
            self.session.stop_after_release_failure.side_effect = stop_error
        with patch.object(release, 'pending_control', return_value=(self.state, self.pending, self.control)), \
                patch.object(release, 'verified_session', return_value=(self.session, b'normal', b'fenced', b'{}')), \
                patch.object(release, 'write_state') as save, \
                patch.object(release, 'write_startup_file', side_effect=ValueError('fixture write failed')):
            with self.assertRaisesRegex(ValueError, 'fixture write failed') as caught:
                release.release(self.value, Path('/fixture'))
        self.assertEqual(self.control['phase'], 'releasing')
        self.assertEqual(save.call_count, 1)
        self.session.stop_after_release_failure.assert_called_once()
        self.session.close.assert_called_once()
        return caught.exception

    def test_release_failure_stops_exact_proxy_and_retains_pending(self):
        error = self.failed_release()
        self.assertTrue(any('stopped cleanly' in note for note in error.__notes__))

    def test_failed_release_stop_reports_possible_ingress(self):
        error = self.failed_release(ValueError('fixture stop unavailable'))
        self.assertTrue(any('UNKNOWN' in note and 'ingress may be active' in note for note in error.__notes__))

    def test_fixed_renderer_derives_fence_from_selected_inputs(self):
        renderer = {'PROXY_MODE': 'caddy-tls', 'HOSTNAME': 'fixture.example', 'HTTP_BIND_PORT': '80',
                    'MCP_PORT': '8081', 'CADDY_TRUSTED_PROXIES': '', 'CADDY_ACCESS_LOG': 'false'}
        normal, verification = release.render_profiles(renderer, 'a' * 32)
        self.assertNotIn(b'protocols h1', normal)
        self.assertIn(b'protocols h1', verification)
        # A body is refused, and a CDN that drops "Content-Length: 0" from a GET is not: absent or exactly 0.
        self.assertNotIn(b'header Content-Length', verification)
        self.assertIn(b'({http.request.header.Content-Length} == "" || {http.request.header.Content-Length} == "0")', verification)
        self.assertIn(b'header !Transfer-Encoding', verification)
        self.assertIn(b'{http.request.orig_uri}', verification)
        self.assertIn(b'>X-Dollhouse-Verification ' + b'a' * 32, verification)
        with self.assertRaises(ValueError):
            release.render_profiles(dict(renderer, HOSTNAME='fixture.example\nrespond 200'), 'a' * 32)

    def test_floor_preserves_historical_inputs_and_both_profiles(self):
        legacy = {'PROXY_MODE': 'caddy-tls', 'HOSTNAME': 'fixture.example', 'HTTP_BIND_PORT': '80',
                  'MCP_PORT': '8081', 'CADDY_TRUSTED_PROXIES': '192.0.2.0/24', 'CADDY_ACCESS_LOG': 'true'}
        token = self.value['token']
        before = release.object_digest(legacy)
        with patch.dict('os.environ', TLS_MIN_VERSION='TLSv1.3', DOLLHOUSE_TLS_MIN_VERSION='TLSv1.3'):
            original = release.render_profiles(legacy, token)
        self.assertEqual(before, release.object_digest(legacy))
        self.assertEqual(original, release.render_profiles(dict(legacy, TLS_MIN_VERSION='TLSv1.2'), token))
        strict = dict(legacy, TLS_MIN_VERSION='TLSv1.3')
        block = b'\ttls {\n\t\tprotocols tls1.3\n\t}\n'
        for default, rendered in zip(original, release.render_profiles(strict, token)):
            self.assertNotIn(b'tls {', default)
            self.assertEqual(rendered.count(block), 1)
            self.assertEqual(rendered.replace(block, b''), default)
        value = dict(self.value, renderer=strict, public_base_url='https://fixture.example')
        with patch.object(release, 'pending_control', return_value=({}, {}, None)), \
                patch.object(release, 'validate_system'), \
                patch.object(release, 'read_current_caddyfile', return_value=original[0]), \
                patch.object(release, 'snapshot_files') as snapshot:
            with self.assertRaisesRegex(ValueError, 'differs from the fixed renderer'):
                release.prepare(value, Path('/fixture'))
            snapshot.assert_not_called()

    def test_invalid_floor_and_renderer_shapes_are_refused(self):
        renderer = {'PROXY_MODE': 'caddy-tls', 'HOSTNAME': 'fixture.example', 'HTTP_BIND_PORT': '80',
                    'MCP_PORT': '8081', 'CADDY_TRUSTED_PROXIES': '', 'CADDY_ACCESS_LOG': 'false',
                    'TLS_MIN_VERSION': 'TLSv1.3'}
        invalid = [dict(renderer, TLS_MIN_VERSION=value) for value in ('', None, 'TLSv1.1', 'tlsv1.3', 'TLSv1.3\n')]
        invalid.extend([dict(renderer, PROXY_MODE='caddy-http'), dict(renderer, EXTRA='true'),
                        {key: value for key, value in renderer.items() if key != 'MCP_PORT'}])
        for profile in invalid:
            with self.subTest(profile=profile), self.assertRaises(ValueError):
                release.render_profiles(profile, self.value['token'])

    def test_adapted_hash_mismatch_refuses_release(self):
        self.pending['token'] = self.value['token']
        self.control.update(proxy={'id': 'fixture'}, normal_config_sha256=release.digest(b'normal'),
                            verification_config_sha256=release.digest(b'fenced'))
        self.session.adapt.side_effect = [b'normal', b'different floor']
        with patch.object(release, 'read_snapshots', return_value=(b'normal', b'fenced')), \
                patch.object(release, 'ActiveConfig', return_value=self.session):
            with self.assertRaisesRegex(ValueError, 'adapted Caddy configuration changed'):
                release.verified_session(Path('/fixture'), 'site', self.pending, self.control)
        self.session.close.assert_called_once()
        self.session.load.assert_not_called()

    def test_probe_deadline_does_not_multiply_by_retries(self):
        with patch.object(release.time, 'monotonic', side_effect=[0, 1, 11]), \
                patch.object(release, 'bounded_input', return_value=b'error\n503') as call:
            with self.assertRaisesRegex(ValueError, 'required status'):
                release.public_probe('https://fixture.example', '/healthz', b'200', False, 10, 'a' * 32)
        self.assertLessEqual(call.call_args.kwargs['timeout'], 12)
        self.assertIn('--http1.1', call.call_args.args[0])
        self.assertFalse([word for word in call.call_args.args[0] if 'content-length' in word.lower()])

    def test_zero_retry_window_attempts_once_and_requires_current_marker(self):
        response = b'HTTP/1.1 200 OK\r\nX-Dollhouse-Verification: ' + b'a' * 32 + b'\r\n\r\nok\n200'
        with patch.object(release, 'bounded_input', return_value=response) as call:
            release.public_probe('https://fixture.example', '/healthz', b'200', False, 0, 'a' * 32)
        self.assertEqual(call.call_count, 1)
        for invalid in (response.replace(b'a' * 32, b'b' * 32),
                        response.replace(b'X-Dollhouse-Verification:', b'X-Unrelated:')):
            with self.subTest(invalid=invalid), patch.object(release, 'bounded_input', return_value=invalid) as call:
                with self.assertRaisesRegex(ValueError, 'required status'):
                    release.public_probe('https://fixture.example', '/healthz', b'200', False, 0, 'a' * 32)
                self.assertEqual(call.call_count, 1)

    def test_denials_require_current_marker_before_drain(self):
        valid = b'HTTP/1.1 503 Service Unavailable\r\nX-Dollhouse-Verification: ' + b'a' * 32 + b'\r\n\r\nno\n503'
        with patch.object(release, 'bounded_input', return_value=valid) as call:
            release.confirm_denials('https://fixture.example', 'a' * 32)
        self.assertEqual(call.call_count, 2)
        post, get = (item.args[0] for item in call.call_args_list)
        self.assertEqual(post[post.index('--request') + 1], 'POST')
        self.assertEqual([word for word in post if ': ' in word or word.startswith('https:')],
                         ['Content-Length: 0', 'https://fixture.example/mcp'])
        self.assertEqual(get[get.index('--request') + 1], 'GET')
        self.assertEqual([word for word in get if ': ' in word or word.startswith('https:')],
                         ['Authorization: Bearer verification-probe', 'https://fixture.example/healthz'])
        for response in (valid.replace(b'a' * 32, b'b' * 32),
                         valid.replace(b'X-Dollhouse-Verification:', b'X-Unrelated:'),
                         valid.replace(b'503', b'200')):
            with self.subTest(response=response), patch.object(release, 'bounded_input', return_value=response) as call:
                with self.assertRaisesRegex(ValueError, 'unsafe probe'):
                    release.confirm_denials('https://fixture.example', 'a' * 32)
                call.assert_called_once()

    def test_denial_probe_waits_for_late_certificate(self):
        valid = b'HTTP/1.1 503 Unavailable\r\nX-Dollhouse-Verification: ' + b'a' * 32 + b'\r\n\r\nno\n503'
        clock = [0.0]

        def advance(seconds):
            clock[0] += seconds

        with patch.object(release.time, 'monotonic', side_effect=lambda: clock[0]), \
                patch.object(release.time, 'sleep', side_effect=advance) as sleep, \
                patch.object(release, 'bounded_input', side_effect=[curl_failure(), curl_failure(), valid, valid]) as call:
            release.confirm_denials('https://fixture.example', 'a' * 32)
        self.assertEqual(call.call_count, 4)
        self.assertEqual(sleep.call_count, 2)
        self.assertGreater(clock[0], 0)
        self.assertLess(clock[0], 120)
        for attempt in call.call_args_list:
            self.assertNotIn('--insecure', attempt.args[0])
            self.assertLessEqual(attempt.kwargs['timeout'], 15)

    def test_denial_probe_without_certificate_fails_within_one_total_window(self):
        clock = [0.0]

        def advance(seconds):
            clock[0] += seconds

        def unavailable(_command, *, timeout):
            self.assertLessEqual(timeout, 120 - clock[0])
            advance(timeout - 3)  # Simulate the full child work budget, retaining cleanup reserve.
            raise curl_failure()

        with patch.object(release.time, 'monotonic', side_effect=lambda: clock[0]), \
                patch.object(release.time, 'sleep', side_effect=advance), \
                patch.object(release, 'bounded_input', side_effect=unavailable) as call:
            with self.assertRaisesRegex(ValueError, 'certificate readiness'):
                release.confirm_denials('https://fixture.example', 'a' * 32)
        self.assertGreater(call.call_count, 1)
        self.assertLessEqual(clock[0], 120)

    def test_denial_probe_does_not_retry_certificate_or_unconfirmed_failures(self):
        for failure in (curl_failure(60), curl_failure(51), curl_failure(58),
                        curl_failure(77), curl_failure(83), curl_failure(28),
                        curl_failure(35, cleaned=False)):
            with self.subTest(status=failure.diagnostic['exit_code']), \
                    patch.object(release.time, 'sleep') as sleep, \
                    patch.object(release, 'bounded_input', side_effect=failure) as call:
                with self.assertRaises(ControlFailure) as caught:
                    release.confirm_denials('https://fixture.example', 'a' * 32)
                self.assertIs(caught.exception, failure)
                call.assert_called_once()
                sleep.assert_not_called()

    def test_bootstrap_warning_requires_the_current_fence_marker(self):
        response = b'HTTP/1.1 503 Unavailable\r\nX-Dollhouse-Verification: ' + b'a' * 32 + b'\r\n\r\nbootstrap_required\n503'
        warning = StringIO()
        with patch.object(release, 'bounded_input', return_value=response), redirect_stderr(warning):
            release.public_probe('https://fixture.example', '/readyz', b'200', True, 0, 'a' * 32)
        self.assertIn('/readyz reports bootstrap_required', warning.getvalue())
        with patch.object(release, 'bounded_input', return_value=response.replace(b'a' * 32, b'b' * 32)):
            with self.assertRaisesRegex(ValueError, 'required status'):
                release.public_probe('https://fixture.example', '/readyz', b'200', True, 0, 'a' * 32)

    def test_public_origin_hostname_is_bound_but_edge_tls_may_front_http(self):
        renderer = {'PROXY_MODE': 'caddy-http', 'HOSTNAME': 'fixture.example', 'HTTP_BIND_PORT': '80',
                    'MCP_PORT': '8081', 'CADDY_TRUSTED_PROXIES': '', 'CADDY_ACCESS_LOG': 'false'}
        value = {'token': 'a' * 32, 'renderer': renderer, 'public_base_url': 'https://fixture.example'}
        state, pending = {}, {}
        with patch.object(release, 'pending_control', return_value=(state, pending, None)), \
                patch.object(release, 'validate_system'), \
                patch.object(release, 'render_profiles', return_value=(b'normal', b'fenced')), \
                patch.object(release, 'read_current_caddyfile', return_value=b'normal'), \
                patch.object(release, 'snapshot_files', side_effect=RuntimeError('snapshot reached')):
            with self.assertRaisesRegex(RuntimeError, 'snapshot reached'):
                release.prepare(value, Path('/fixture'))
            with self.assertRaisesRegex(ValueError, 'differs from the selected'):
                release.prepare(dict(value, public_base_url='https://other.example'), Path('/fixture'))


if __name__ == '__main__':
    unittest.main()
