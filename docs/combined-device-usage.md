# Combined device usage: reporting and rollout

Antigravity historical token usage remains a local input. On supported macOS
builds, the Electron desktop app reads Antigravity account quota only via the
official `agy usage --json` command. The previous private quota polling path is
retired, with no unofficial fallback. Widgets read the published quota snapshot;
neither they nor the standalone native menu bar query Antigravity directly.
The Devices reopening/cache fix remains an independent desktop change.

## One contract

- One initiator instant, IANA reporting zone, inclusive civil dates, half-open UTC
  boundaries, provider filter and gateway counting policy. `week` includes today
  and the previous six civil days; daylight-saving boundaries need not be 24 hours.
- Peers must echo and conform to the full exact window. An older paired peer that
  responds with only unversioned calendar-date totals is shown as unavailable;
  these totals are not relabeled. Update only the existing peer service after the
  owner approves device deployment. The older service can still answer legacy
  clients. Existing pairing does not need to be repeated for a protocol update.
- A failed network request may use a compatible report from the current pairing
  that is up to six hours old. It is visibly marked cached, with its original
  observation time. A changed date/zone/tool filter or pairing invalidates it.
  Late responses cannot overwrite a newer cached generation. A missing device
  is not interpreted as a zero-usage device.
- The details merged across devices are aggregates. Project, branch, pull-request,
  session and optimization details stay on the current device. Combined cost is an
  API-equivalent estimate, not a statement; sessions are not deduplicated across
  devices. Quota is account-scoped and must never be summed across machines.
  Antigravity historical usage analytics read saved local data without opening a
  service or invoking the quota command. Unreadable historical inputs reduce
  coverage; they are not counted as zero.

- App Overview, Spend and Models use the canonical result rather than blending the
  legacy local report with a combined headline. Model comparison is aggregate-only.
  Period comparison uses two dates from the same complete snapshot so device scope
  cannot differ. Daily combined budget has its own saved setting, and dashboard
  warnings don't reuse a local budget. Spend can export a scoped JSON summary.

## Widgets and staged installation

The v2 usage card reads the same reporting path, with seven civil days and an
explicit date/zone/selection/device coverage label. All providers are accounted
for; visible Codex, ZCode and Antigravity rows are joined by an **Other** bucket.
Usage and quota use separate atomic `usage-v2.json` / `quota-v2.json` generations
and timestamps. A quota outage does not stop usage. Quota is labelled **this account**, never
combined or summed. An optional Antigravity quota row is displayed only with
official provenance and 1–24 valid unique windows; broken or unmarked optional
rows do not hide other providers. The bridge exposes independent v2 routes
while keeping legacy v1 routes. Legacy fallback keeps its source time and
device-local usage label; only v2 usage can be shown as Combined. The v1
snapshot is not overwritten by the v2 publisher. An old reader will not display the new v2 usage; coordinated upgrade of
the host, bridge, WidgetKit and Scriptable is required. Never roll out just a new
producer and call it verified. Keep the existing installed app/service until that
step is explicitly approved.

Cloud checks can cover exact CLI windows, loopback device transport with synthetic
data, Electron renderer, and the Scriptable code and bridge. Linux cannot verify
native Swift compilation or the actual Mac/iPhone rendering. The native combined menu bar also refuses legacy or
previous-day data and follows the selected provider. On a physical canary,
verify `2/2` with both devices upgraded and compare identical window/tool figures
in Overview, Spend, Models, menu bar, Notification Center today/trend and the
Scriptable card. Disconnect a paired peer, restore it, cross reporting midnight,
and validate independently failing quota versus successful usage. Record each
surface's visible value and time with the candidate SHA; delayed OS redraw is not
proof that the latest snapshot was displayed.
