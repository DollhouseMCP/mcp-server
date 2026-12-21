# Hosted console data lists

## Browsing Audit

Audit requires an elevated session with `console:admin:audit`. The three feeds cover administrative actions, approval metadata and authentication events for the deployment. The existing five-minute step-up still applies to admin and approval detail requests and to admin export. Authentication expands the fields already in the list response.

Search matches a literal phrase anywhere in the permitted history, ignoring case. Search and text filters apply after a short pause. Press Enter to apply them immediately. If a request is still running, only the latest search runs next.

Combine exact filters with local start and end times. Remove a chip to clear one condition, or use Reset to clear all conditions. Click a column heading to sort or reverse it. Choose Highlight to follow one field down the table. Clicking a cell also highlights its field.

| Key | Effect with a row focused |
| --- | --- |
| Arrow Up / Down | Focus the adjacent record, skipping any open detail |
| Enter | Open or close the row in place |
| Escape | Close the open detail and return focus to its row |
| Space | Toggle selection when enabled |
| Page Up / Down | Change page and focus the first row |

Selection is local to each list and survives paging. Export all records always uses the complete admin stream, independent of selections and filters. The console labels exports stopped at the 10,000-record cap as incomplete.

## Audit list requests

Use GET on `/api/v1/admin/audit/{feed}`. The console sends `sortBy=occurred_at&sortDir=desc&page=1&limit=50` initially. The limit is bounded to 1–100. Use `asc` or `desc`, an optional `q` of up to 200 characters and inclusive UTC ISO timestamps in `from` and `to`.

| Feed | Additional sort fields | Exact filters |
| --- | --- | --- |
| `admin` | `actor`, `operation`, `capability`, `target`, `result` | `actor`, `operation`, `result` |
| `approvals` | `tool_name`, `operation`, `decision_source`, `result` | `tool_name`, `operation`, `decision_source`, `result` |
| `authentication` | `event`, `actor`, `result`, `error_code`, `client_ip` | `event`, `actor`, `result` |

Repeat the criteria with the opaque `page.next_cursor` as `cursor` to advance. To jump, include the desired one-based `page` with that cursor. A null next cursor indicates the end. Each query holds an upper bound on sequence ID for admin actions or event time for approvals and authentication. This keeps newer events from shifting page offsets. Retention or backdated inserts can still change results. Refresh starts a new query. Legacy requests with only limit and cursor keep their existing traversal order.

## Reusing the widget

Import `ConsoleDataList` from `console-data-list.js` and pass a container and configuration. See `auditConfig` in `audit.js` for an adapter. Call `activate()` when the panel becomes visible and `destroy()` when removing it.

- Supply a label, columns keyed by field, sortable fields in default-first order and filter facets. Column values render as text. An options array gives a facet a dropdown.
- Implement `fetchPage` with the supplied abort signal. Apply search and filters before sorting and slicing. Use a stable tie-breaker and return items plus page metadata. A numbered jump may reuse a cursor to keep the original upper bound.
- Return DOM nodes from `renderDetail` and use its highlight helper for untrusted text. Pass its independent signal to detail fetches.
- Enable `selectable` for items with stable IDs. An optional `onSelectionChange` callback receives a copy of the selected ID set.
