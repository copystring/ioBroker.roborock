![Logo](admin/roborock.png)
# ioBroker.roborock

[![NPM version](https://img.shields.io/npm/v/iobroker.roborock.svg)](https://www.npmjs.com/package/iobroker.roborock)
[![Downloads](https://img.shields.io/npm/dm/iobroker.roborock.svg)](https://www.npmjs.com/package/iobroker.roborock)
![Number of Installations](https://iobroker.live/badges/roborock-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/roborock-stable.svg)

[![NPM](https://nodei.co/npm/iobroker.roborock.png?downloads=true)](https://nodei.co/npm/iobroker.roborock/)

**Tests:** ![Test and Release](https://github.com/copystring/ioBroker.roborock/workflows/Test%20and%20Release/badge.svg)

**Translation:** [![Translation status](https://weblate.iobroker.net/widgets/adapters/-/roborock/svg-badge.svg)](https://weblate.iobroker.net/engage/adapters/?utm_source=widget)

## Roborock adapter for ioBroker

This adapter allows you the control, get states, cleaning history and view the map of a Roborock vacuum cleaner which is set up in the Roborock app.

- [Requirements](#requirements)
- [Supported robots](#supported-robots)
- [Zone cleaning](#zone-cleaning)
- [Script usage](#script-usage)
- [Changelog](#changelog)
- [License](#license)

**This adapter uses Sentry libraries to automatically report exceptions and code errors to the developers.** For more details and for information how to disable the error reporting see [Sentry-Plugin Documentation](https://github.com/ioBroker/plugin-sentry#plugin-sentry)! Sentry reporting is used starting with js-controller 3.0.

## Requirements

- Node.js >= 22.22.2
- ioBroker.admin >= 7.6.17
- ioBroker.js-controller >= 8.0.2

## Supported robots

- **S-Series:** S4, S4 Max, S5 Max, S6, S6 Pure, S6 MaxV, S7, S7 MaxV (Pro/Ultra), S7 Pro Ultra, S7 Max Ultra, S8, S8+, S8 Pro Ultra, S8 MaxV Ultra
- **Q-Series:** Q5 Pro, Q7, Q7 Pro, Q7 Max, Q7 L5, Q8 Max
- **Q Revo:** Q Revo, Q Revo Pro
- **Qrevo:** Qrevo Slim, Qrevo S, Qrevo Curve, Qrevo Curv Series, Qrevo Edge, Qrevo Edge Series, Qrevo L, Qrevo Master, Qrevo MaxV
- **Saros:** Saros 10, Saros 10R, Saros 20 / Saros 20X, Saros Z70

## Zeo One washer settings

For `roborock.wm.a102`, writable settings are available under `Devices.<DUID>.commands`:

| State | Values |
| --- | --- |
| `sound` | `0` off, `1` on |
| `child_lock` | `0` off, `1` on |
| `cache_washing_preference` | `0` off, `1` on |
| `detergent_level`, `softener_level` | `0` off, `1` low, `2` medium, `3` high |
| `save_program` | JSON configuration for the appliance's app-program shortcut; does not start a cycle |

Write with `ack: false`. The numeric settings mirror device reports. Dosing changes require an idle, shut-down or completed appliance; saving a program requires standby. Device reports confirm writes, with a 10-second deadline. A broker acknowledgement alone does not confirm a setting.

Example for `save_program` (Quick, wash and dry, 40 °C, one rinse, 1400 rpm, medium drying):

```json
{"mode":2,"program":2,"temperatureLevel":3,"rinse":1,"spinLevel":7,"dryingLevel":2}
```

Modes: `1` wash, `2` wash and dry, `3` dry. Temperature levels: `1` cold, `2` 30 °C, `3` 40 °C, `4` 60 °C, `5` 90 °C, `6` 20 °C. Spin levels: `1` off, `2` 400, `3` 600, `4` 800, `5` 1000, `6` 1200, `7` 1400 rpm. Drying levels: `1` low, `2` medium, `3` high.

Only combinations from the original regional AppPlugin charts are accepted. Omitted options use the chart defaults. `deviceStatus.program_options` lists the options after the device's GeneralInfo report. Existing numeric status IDs and named read-only aliases are retained.

Raw DP states, named aliases and decoded app-program fields now include the available AppPlugin display names and enum labels. Names carry the plugin's translations; enum labels follow the ioBroker system language. Missing translations use the same English/Chinese fallback as the app. Numeric IDs, raw values and existing alias values remain unchanged. Unknown values and bit fields do not receive invented enum labels.

These controls are reconstructed from the original AppPlugin and APK; write behaviour still requires confirmation on a real Zeo One.

## Map backups

Supported V1 vacuums expose `manual`, `history` or `cloud` under `Devices.<duid>.mapBackups`. The choice depends on device capabilities, not the number of saved floors. **Restoring overwrites the active map and can remove associated settings.** Only restore when idle or charging.

### Cloud backup (owner only)

Enable cloud backup and accept the privacy terms in the Roborock app. The adapter only supports devices that report consent through firmware. It never changes these settings. `mapBackups.cloud.maps.<mapId>` shows the latest backup name and `backupTime` (Unix milliseconds; 0 means unavailable). The adapter downloads encrypted mapping metadata, not map images.

Check the active floor, then press the button in ioBroker Objects or write `true` from a script. No separate confirmation object or VIS dialog is required:

- `mapBackups.cloud.app_backup_file_to_server` backs up the active map and can replace a previous backup.
- `mapBackups.cloud.app_recover_server_backup_file` overwrites the active map with its latest cloud backup. The RPC cannot select a timestamp. If the backup has changed, the adapter updates the list instead of restoring it. Check the new timestamp before pressing the same button again.

`back_up_migration` and `recover_migration` under `mapBackups.cloud` report 0 idle, 1 processing, 2 succeeded or 3 failed. A button reset does not mean success. If completion cannot be confirmed, verify the result in the app before restarting the adapter. Full-device restore, deletion and migration are not exposed.

### Manual backup (multi-floor devices)

Write `true` to a button under `mapBackups.manual`:

- `manual_bak_map` saves the active map on the robot. This can replace the previous backup.
- `recover_multi_map` **overwrites the active map** with its manual backup. If the timestamp has changed, the adapter updates the display without restoring. Check the floor and updated timestamp, then press the same button again if you still want to restore.

`mapBackups.manual.maps.<mapFlag>.add_time` shows the first backup timestamp in milliseconds since the Unix epoch (0 if unavailable). Each numbered folder carries the floor name. To change floors, use the existing `commands.load_multi_map` and wait for the switch to complete. The robot accepts a map ID, not a backup ID. Both actions are blocked if the reported capacity differs from one or the active map has multiple backup entries.

### Map history (single-floor devices)

Enable map saving in the Roborock app. Under `mapBackups.history`:

1. The list loads automatically. Press `get_recover_maps` only to refresh it. The adapter shows up to two entries, prioritizing manual edits. `maps.<id>.name` and `time` describe each entry (Unix milliseconds; 0 means no longer available).
2. Choose a version from the `selectedId` dropdown. Scripts should wait for `ack: true`. This local selection sends no device command. `-1` means no selection.
3. Check the version and press `recover_map`. The adapter checks both ID and timestamp against the current list. A refresh, restart or restore attempt clears the selection. Never automate confirmation on a change of `selectedId`.

A button reset is not proof of success. After a timeout, check the map in the app before trying again.

## Zone cleaning
This feature only works when map creation is enabled in the adapter options. Open the map from the Roborock tab in ioBroker Admin; no web adapter instance is required for this tab. The map is available through ioBroker Admin.

### Map creation does not work on raspberry pi
- Draw your square meant for cleaning. Roborock supports up to 4 cleaning zones at once.

 ![](https://github.com/copystring/ioBroker.roborock/blob/main/images/Rockrock_zone_cleaning.gif)

## Script usage

### Refresh device status

Based on Gaspode69's contribution in #1472, `refresh_status` requests fresh status for one supported device:

```javascript
sendTo("roborock.0", "refresh_status", { duid: "DEVICE_DUID" }, response => {
    if (response.error) {
        log(response.error, "warn");
        return;
    }
    // Fresh status has been processed into the device's ioBroker states.
    log("Device status refreshed");
});
```

The callback returns `{ result: "ok" }` only after status processing, or `{ error: "..." }` on failure. Concurrent requests for the same device share one refresh. V1 and Q7/B01 use their normal request/response path, with a 10-second overall refresh deadline and no automatic retries inside that deadline. Cancellation removes queued requests and aborts outstanding publishing; an ioBroker write already handed to the state database cannot be revoked. Q10 waits up to 10 seconds for newly processed numeric status after requesting DP 102; because that protocol has no request correlation ID, a fresh unsolicited status can satisfy the request too. A broker acknowledgement alone is not enough. A01 washing machines (cloud category `roborock.wm`) query operating state DP 203; A01 wet/dry cleaners (`roborock.wetdryvac`) query DP 201 via ID_QUERY 10000. A01 also waits up to 10 seconds for the newly received operating-state value to be written successfully; it does not request or guarantee a full snapshot of every device property. Like Q10, A01 has no request correlation ID, so a fresh matching push can satisfy the refresh. Other A01 categories and generic handlers without confirmed refresh support return an explicit error. Adapter shutdown cancels pending refreshes. Normal polling remains unchanged. A01 framing and DP selection follow [python-roborock's A01 implementation](https://github.com/Python-roborock/python-roborock/blob/109f433556e3c30c08eae34dbb2549f516509967/roborock/devices/rpc/a01_channel.py); this implementation has automated tests but has not been verified on physical A01 hardware.

## Changelog
<!--
	Placeholder for the next version (at the beginning of the line):
	### **WORK IN PROGRESS**
-->
### **WORK IN PROGRESS**

* (copystring) BREAKING: Requires js-controller 8.0.2 or newer. Fixed missing dock commands when loading TypeScript with tsx (#1543).
* (copystring) Added manual and cloud map backups and selectable single-floor map history for supported V1 vacuums (#1508).
* (ttoebbe) Added the `resolve_error` button to clear a latched dock error, like "Resolved" in the Roborock app (devices reporting `dock_error_status`).
* (ticaki) Vacuum robots using 1.0 or L01 apply pushed states immediately and reject delayed status updates. Devices advertising IOTBaseMsg can also report status changes between polls.

### 0.8.0 (2026-10-11)

* (copystring) Added Roborock Q7 Pro support for maps, status and consumables.
* (copystring) Improved multi-step scene execution and local connections for B01 devices.
* (copystring) Coordinated UDP discovery when multiple adapter instances run.
* (copystring) Corrected the Qrevo Edge 2 water mode mapping.
* (gemsli) Fixed segment cleaning for rooms with inactive map states.
* (copystring) Fixed cloud reauthentication after HomeData 401 responses and corrected S7 dock error handling.

### 0.7.4 (2026-06-07)

* (copystring) Documented tested Roborock S8+ support.
* (copystring) Fixed consumable percentage values for devices where Roborock reports maintenance data via HomeData.
* (copystring) Re-enabled macOS support and added macOS test coverage.
* (copystring) Improved dependency update automation so updates are checked weekly and merged only after successful checks.
* (copystring) Updated `p-queue` to 9.3.0 and `protobufjs` to 8.5.0.
* (copystring) Improved CI performance for Linux, macOS and Windows adapter tests without reducing test coverage.

### 0.7.3 (2026-05-22)

* (copystring) Fixed V1 auto-empty dust collection to use the AppPlugin-verified `app_start_collect_dust` command.

### 0.7.2 (2026-05-20)

* (copystring) Fixed missing auto-empty command for Roborock Qrevo MaxV (#1272).
* (copystring) Fixed local endpoint refresh after temporary MQTT outages so stale local IP recovery retries immediately again.
* (copystring) Require bug reports to upload a `.txt` debug log file.

### 0.7.1 (2026-05-19)

* (copystring) Fixed local TCP recovery when a Roborock device gets a new LAN IP address.
* (copystring) Updated dependencies: `@napi-rs/canvas` to 1.0.0, `protobufjs` to 8.2.0 and `zod` to 4.4.3.
* (copystring) Resolved npm audit security advisories in transitive dependencies and documented the temporary dependency overrides.

Older changelog entries are available in [CHANGELOG_OLD.md](CHANGELOG_OLD.md).

## License

MIT License

Copyright (c) 2026-2027 copystring <copystring@gmail.com>

See [LICENSE](LICENSE) for the full license text.
