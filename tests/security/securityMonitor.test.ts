/**
 * Tests for SecurityMonitor
 */

import { jest } from '@jest/globals';
import { BestEffortDelivery } from '../../src/logging/BestEffortDelivery.js';
import { logger } from '../../src/utils/logger.js';
import { SecurityMonitor } from '../../src/security/securityMonitor.js';

const RUNTIME_REQUEST_SOURCE = 'runtime-request';

describe('SecurityMonitor', () => {
  let consoleErrorSpy: jest.SpiedFunction<typeof console.error>;
  let consoleWarnSpy: jest.SpiedFunction<typeof console.warn>;
  let consoleLogSpy: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    
    // Clear any existing events
    SecurityMonitor.clearAllEventsForTesting();
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
    consoleLogSpy.mockRestore();
  });

  describe('logSecurityEvent', () => {
    it('replays startup events when the unified listener requests the backlog', () => {
      SecurityMonitor.logSecurityEvent({
        type: 'INTEGRATION_SECURITY_DECISION',
        severity: 'MEDIUM',
        source: 'startup-seed-loader',
        details: 'Seed rejected before log hooks were wired',
      });
      const listener = jest.fn();

      const unsubscribe = SecurityMonitor.addLogListener(listener, { replayExisting: true });
      SecurityMonitor.logSecurityEvent({
        type: 'INTEGRATION_SECURITY_DECISION',
        severity: 'LOW',
        source: RUNTIME_REQUEST_SOURCE,
        details: 'Runtime integration request allowed',
      });

      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener.mock.calls[0]?.[0]).toMatchObject({ source: 'startup-seed-loader' });
      expect(listener.mock.calls[0]?.[1]).toEqual({ replayed: true });
      expect(listener.mock.calls[1]?.[0]).toMatchObject({ source: RUNTIME_REQUEST_SOURCE });
      expect(listener.mock.calls[1]?.[1]).toEqual({ replayed: false });
      unsubscribe();
    });

    it('captures request attribution before a security event enters the replay backlog', () => {
      const contextTracker = {
        getCorrelationId: jest.fn(() => 'REQUEST-CORRELATION'),
        getSessionContext: jest.fn(() => ({
          userId: 'request-user',
          sessionId: 'request-session',
          tenantId: null,
          transport: 'http' as const,
          createdAt: Date.now(),
        })),
      };
      const attributionProvider = jest.fn(() => contextTracker);
      const monitor = new SecurityMonitor(attributionProvider);
      expect(attributionProvider).not.toHaveBeenCalled();
      monitor.instanceLogSecurityEvent({
        type: 'INTEGRATION_SECURITY_DECISION',
        severity: 'LOW',
        source: RUNTIME_REQUEST_SOURCE,
        details: 'Request completed before log hooks were wired',
      });
      expect(attributionProvider).toHaveBeenCalledTimes(1);
      const listener = jest.fn();

      monitor.instanceAddLogListener(listener, { replayExisting: true });

      expect(listener).toHaveBeenCalledWith(expect.objectContaining({
        correlationId: 'REQUEST-CORRELATION',
        userId: 'request-user',
        sessionId: 'request-session',
      }), { replayed: true });
    });

    it('records security events when optional request attribution is unavailable', () => {
      const monitor = new SecurityMonitor(() => {
        throw new Error('disposed context tracker');
      });

      expect(() => monitor.instanceLogSecurityEvent({
        type: 'INTEGRATION_SECURITY_DECISION',
        severity: 'LOW',
        source: RUNTIME_REQUEST_SOURCE,
        details: 'Request completed after attribution teardown',
      })).not.toThrow();

      expect(monitor.instanceGetRecentEvents()).toEqual([
        expect.objectContaining({
          source: RUNTIME_REQUEST_SOURCE,
          details: 'Request completed after attribution teardown',
        }),
      ]);
    });

    it('reports attribution and critical alert delivery failures independently', () => {
      const monitor = new SecurityMonitor(() => { throw new Error('unavailable context'); });
      const report = jest.fn();
      for (const guard of Object.values(monitor)) {
        if (guard instanceof BestEffortDelivery) Object.defineProperty(guard, 'report', { value: report });
      }
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => { throw new Error('warn unavailable'); });
      const error = jest.spyOn(logger, 'error').mockImplementation(() => { throw new TypeError('alert unavailable'); });
      try {
        monitor.instanceLogSecurityEvent({
          type: 'INTEGRATION_SECURITY_DECISION', severity: 'CRITICAL',
          source: RUNTIME_REQUEST_SOURCE, details: 'Delivery isolation',
        });
        expect(report).toHaveBeenCalledTimes(2);
        expect(report).toHaveBeenCalledWith('SecurityMonitor attribution', 0, 'Error');
        expect(report).toHaveBeenCalledWith('SecurityMonitor alert', 0, 'TypeError');
        expect(monitor.instanceGetRecentEvents()).toHaveLength(1);
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    });

    it('does not clear a newer DI monitor when an older container is disposed', () => {
      const olderMonitor = new SecurityMonitor();
      const newerMonitor = new SecurityMonitor();
      SecurityMonitor.setInstance(olderMonitor);
      SecurityMonitor.setInstance(newerMonitor);

      SecurityMonitor.clearInstance(olderMonitor);
      SecurityMonitor.logSecurityEvent({
        type: 'INTEGRATION_SECURITY_DECISION',
        severity: 'LOW',
        source: 'newer-container',
        details: 'Newer monitor remains active',
      });

      expect(olderMonitor.instanceGetRecentEvents()).toHaveLength(0);
      expect(newerMonitor.instanceGetRecentEvents()).toEqual([
        expect.objectContaining({ source: 'newer-container' }),
      ]);
    });

    it('should store critical events in memory', () => {
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_INJECTION_ATTEMPT',
        severity: 'CRITICAL',
        source: 'test',
        details: 'Critical injection detected'
      });

      const events = SecurityMonitor.getRecentEvents();
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('CONTENT_INJECTION_ATTEMPT');
      expect(events[0].severity).toBe('CRITICAL');
      expect(events[0].details).toBe('Critical injection detected');
      // In test environment, console output is suppressed
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it('should store high severity events in memory', () => {
      SecurityMonitor.logSecurityEvent({
        type: 'PATH_TRAVERSAL_ATTEMPT',
        severity: 'HIGH',
        source: 'test',
        details: 'Path traversal detected'
      });

      const events = SecurityMonitor.getRecentEvents();
      expect(events).toHaveLength(1);
      expect(events[0].severity).toBe('HIGH');
      // In test environment, console output is suppressed
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(consoleWarnSpy).not.toHaveBeenCalled();
    });

    it('should store medium severity events in memory', () => {
      SecurityMonitor.logSecurityEvent({
        type: 'RATE_LIMIT_EXCEEDED',
        severity: 'MEDIUM',
        source: 'test',
        details: 'Rate limit hit'
      });

      const events = SecurityMonitor.getRecentEvents();
      expect(events).toHaveLength(1);
      expect(events[0].severity).toBe('MEDIUM');
      // In test environment, console output is suppressed
      expect(consoleWarnSpy).not.toHaveBeenCalled();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it('should store low severity events in memory', () => {
      SecurityMonitor.logSecurityEvent({
        type: 'TOKEN_VALIDATION_FAILURE',
        severity: 'LOW',
        source: 'test',
        details: 'Invalid token format'
      });

      const events = SecurityMonitor.getRecentEvents();
      expect(events).toHaveLength(1);
      expect(events[0].severity).toBe('LOW');
      // In test environment, console output is suppressed
      expect(consoleLogSpy).not.toHaveBeenCalled();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it('should store events in memory', () => {
      SecurityMonitor.logSecurityEvent({
        type: 'YAML_INJECTION_ATTEMPT',
        severity: 'CRITICAL',
        source: 'test',
        details: 'YAML injection'
      });

      const events = SecurityMonitor.getRecentEvents();
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('YAML_INJECTION_ATTEMPT');
      expect(events[0].timestamp).toBeDefined();
      expect(events[0].id).toMatch(/^SEC-\d+-\d+$/);
    });

    it('should maintain circular buffer of MAX_EVENTS', () => {
      // Add more than MAX_EVENTS (1000)
      for (let i = 0; i < 1005; i++) {
        SecurityMonitor.logSecurityEvent({
          type: 'CONTENT_INJECTION_ATTEMPT',
          severity: 'LOW',
          source: 'test',
          details: `Event ${i}`
        });
      }

      const events = SecurityMonitor.getRecentEvents(2000);
      expect(events).toHaveLength(1000); // Should be capped at MAX_EVENTS
    });
  });

  describe('getRecentEvents', () => {
    beforeEach(() => {
      // Add test events
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_INJECTION_ATTEMPT',
        severity: 'HIGH',
        source: 'test1',
        details: 'Event 1'
      });
      SecurityMonitor.logSecurityEvent({
        type: 'YAML_INJECTION_ATTEMPT',
        severity: 'CRITICAL',
        source: 'test2',
        details: 'Event 2'
      });
      SecurityMonitor.logSecurityEvent({
        type: 'PATH_TRAVERSAL_ATTEMPT',
        severity: 'MEDIUM',
        source: 'test3',
        details: 'Event 3'
      });
    });

    it('should return specified number of recent events', () => {
      const events = SecurityMonitor.getRecentEvents(2);
      expect(events).toHaveLength(2);
      expect(events[0].details).toBe('Event 2');
      expect(events[1].details).toBe('Event 3');
    });

    it('should return all events if count exceeds total', () => {
      const events = SecurityMonitor.getRecentEvents(10);
      expect(events).toHaveLength(3);
    });
  });

  describe('getEventsBySeverity', () => {
    beforeEach(() => {
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_INJECTION_ATTEMPT',
        severity: 'CRITICAL',
        source: 'test',
        details: 'Critical 1'
      });
      SecurityMonitor.logSecurityEvent({
        type: 'YAML_INJECTION_ATTEMPT',
        severity: 'CRITICAL',
        source: 'test',
        details: 'Critical 2'
      });
      SecurityMonitor.logSecurityEvent({
        type: 'PATH_TRAVERSAL_ATTEMPT',
        severity: 'HIGH',
        source: 'test',
        details: 'High 1'
      });
    });

    it('should filter events by severity', () => {
      const criticalEvents = SecurityMonitor.getEventsBySeverity('CRITICAL');
      expect(criticalEvents).toHaveLength(2);
      
      const highEvents = SecurityMonitor.getEventsBySeverity('HIGH');
      expect(highEvents).toHaveLength(1);
      
      const lowEvents = SecurityMonitor.getEventsBySeverity('LOW');
      expect(lowEvents).toHaveLength(0);
    });
  });

  describe('getEventsByType', () => {
    beforeEach(() => {
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_INJECTION_ATTEMPT',
        severity: 'HIGH',
        source: 'test',
        details: 'Injection 1'
      });
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_INJECTION_ATTEMPT',
        severity: 'CRITICAL',
        source: 'test',
        details: 'Injection 2'
      });
      SecurityMonitor.logSecurityEvent({
        type: 'YAML_INJECTION_ATTEMPT',
        severity: 'CRITICAL',
        source: 'test',
        details: 'YAML 1'
      });
    });

    it('should filter events by type', () => {
      const contentEvents = SecurityMonitor.getEventsByType('CONTENT_INJECTION_ATTEMPT');
      expect(contentEvents).toHaveLength(2);
      
      const yamlEvents = SecurityMonitor.getEventsByType('YAML_INJECTION_ATTEMPT');
      expect(yamlEvents).toHaveLength(1);
    });
  });

  describe('generateSecurityReport', () => {
    beforeEach(() => {
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_INJECTION_ATTEMPT',
        severity: 'CRITICAL',
        source: 'test',
        details: 'Critical injection'
      });
      SecurityMonitor.logSecurityEvent({
        type: 'YAML_INJECTION_ATTEMPT',
        severity: 'HIGH',
        source: 'test',
        details: 'YAML issue'
      });
      SecurityMonitor.logSecurityEvent({
        type: 'PATH_TRAVERSAL_ATTEMPT',
        severity: 'MEDIUM',
        source: 'test',
        details: 'Path issue'
      });
      SecurityMonitor.logSecurityEvent({
        type: 'RATE_LIMIT_EXCEEDED',
        severity: 'LOW',
        source: 'test',
        details: 'Rate limit'
      });
    });

    it('should generate comprehensive security report', () => {
      const report = SecurityMonitor.generateSecurityReport();
      
      expect(report.totalEvents).toBe(4);
      expect(report.eventsBySeverity.CRITICAL).toBe(1);
      expect(report.eventsBySeverity.HIGH).toBe(1);
      expect(report.eventsBySeverity.MEDIUM).toBe(1);
      expect(report.eventsBySeverity.LOW).toBe(1);
      
      expect(report.eventsByType['CONTENT_INJECTION_ATTEMPT']).toBe(1);
      expect(report.eventsByType['YAML_INJECTION_ATTEMPT']).toBe(1);
      expect(report.eventsByType['PATH_TRAVERSAL_ATTEMPT']).toBe(1);
      expect(report.eventsByType['RATE_LIMIT_EXCEEDED']).toBe(1);
      
      expect(report.recentCriticalEvents).toHaveLength(1);
    });
  });

  describe('clearOldEvents', () => {
    it('should remove events older than specified days', () => {
      // Add an old event
      const oldEvent = {
        type: 'CONTENT_INJECTION_ATTEMPT' as const,
        severity: 'HIGH' as const,
        source: 'test',
        details: 'Old event',
        timestamp: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(), // 8 days old
        id: 'SEC-old-1'
      };
      
      SecurityMonitor['events'].push(oldEvent);
      
      // Add a recent event
      SecurityMonitor.logSecurityEvent({
        type: 'YAML_INJECTION_ATTEMPT',
        severity: 'CRITICAL',
        source: 'test',
        details: 'Recent event'
      });
      
      expect(SecurityMonitor.getRecentEvents()).toHaveLength(2);
      
      // Clear events older than 7 days
      SecurityMonitor.clearOldEvents(7);
      
      const remainingEvents = SecurityMonitor.getRecentEvents();
      expect(remainingEvents).toHaveLength(1);
      expect(remainingEvents[0].details).toBe('Recent event');
    });
  });

  describe('Event deduplication', () => {
    it('retains each Companion audit record across users in the same deduplication window', () => {
      const users = ['alice', 'bob'];
      for (const user of users) {
        const source = 'CompanionAuthChallenges';
        SecurityMonitor.logSecurityEvent({
          source, type: 'VERIFICATION_FAILED', severity: 'MEDIUM', details: 'Companion challenge verification failed',
          metadata: { user_id: user, challenge_id: user + '-burn', code: 'invalid_number_choice' },
        });
        SecurityMonitor.logSecurityEvent({
          source, type: 'OPERATION_COMPLETED', severity: 'HIGH', details: 'Companion challenge denied',
          metadata: { user_id: user, challenge_id: user + '-deny', report_unrecognized: true },
        });
        for (const details of ['Companion signing key enrolled', 'Companion signing key rotated', 'Companion device revoked']) {
          SecurityMonitor.logSecurityEvent({
            source: 'CompanionDeviceStore', type: 'OPERATION_COMPLETED', severity: 'LOW', details,
            metadata: { user_id: user, device_id: user + '-device' },
          });
        }
      }
      const events = SecurityMonitor.getRecentEvents();
      expect(events.map(event => [event.details, event.metadata])).toEqual(users.flatMap(user => [
        ['Companion challenge verification failed', { user_id: user, challenge_id: user + '-burn', code: 'invalid_number_choice' }],
        ['Companion challenge denied', { user_id: user, challenge_id: user + '-deny', report_unrecognized: true }],
        ['Companion signing key enrolled', { user_id: user, device_id: user + '-device' }],
        ['Companion signing key rotated', { user_id: user, device_id: user + '-device' }],
        ['Companion device revoked', { user_id: user, device_id: user + '-device' }],
      ]));
    });

    it('should suppress repeated identical events', () => {
      const event = {
        type: 'CONTENT_INJECTION_ATTEMPT' as const,
        severity: 'HIGH' as const,
        source: 'content_validation',
        details: 'Detected pattern: Path traversal attempt',
      };

      SecurityMonitor.logSecurityEvent(event);
      SecurityMonitor.logSecurityEvent(event);
      SecurityMonitor.logSecurityEvent(event);

      const events = SecurityMonitor.getRecentEvents();
      expect(events).toHaveLength(1);
    });

    it('should not suppress events with different details', () => {
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_INJECTION_ATTEMPT',
        severity: 'HIGH',
        source: 'content_validation',
        details: 'Pattern A',
      });
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_INJECTION_ATTEMPT',
        severity: 'HIGH',
        source: 'content_validation',
        details: 'Pattern B',
      });

      const events = SecurityMonitor.getRecentEvents();
      expect(events).toHaveLength(2);
    });

    it('should not suppress events with different types', () => {
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_INJECTION_ATTEMPT',
        severity: 'HIGH',
        source: 'test',
        details: 'Same details',
      });
      SecurityMonitor.logSecurityEvent({
        type: 'PATH_TRAVERSAL_ATTEMPT',
        severity: 'HIGH',
        source: 'test',
        details: 'Same details',
      });

      const events = SecurityMonitor.getRecentEvents();
      expect(events).toHaveLength(2);
    });

    it('should retain repeated integration security decisions', () => {
      const event = {
        type: 'INTEGRATION_SECURITY_DECISION' as const,
        severity: 'MEDIUM' as const,
        source: 'integration-test',
        details: 'Identical decision details',
      };

      SecurityMonitor.logSecurityEvent(event);
      SecurityMonitor.logSecurityEvent(event);

      expect(SecurityMonitor.getRecentEvents()).toHaveLength(2);
    });

    it('should handle high-volume repeated events without memory growth', () => {
      // Simulate element load flooding — same event 500 times
      for (let i = 0; i < 500; i++) {
        SecurityMonitor.logSecurityEvent({
          type: 'CONTENT_INJECTION_ATTEMPT',
          severity: 'HIGH',
          source: 'content_validation',
          details: 'Detected pattern: Instruction override',
        });
      }

      // Should only have 1 event stored, not 500
      const events = SecurityMonitor.getEventsByType('CONTENT_INJECTION_ATTEMPT');
      expect(events).toHaveLength(1);
    });
  });
});
