# Elitejobs Hub — Backup, Upgrade, and Rollback Instructions

## Overview

This document explains how to safely upgrade the Hub and recover from problems.

The Hub stores ALL data on disk. A proper upgrade never loses anything.

## Runtime Data Files

These files are created automatically and NEVER overwritten during startup or upgrade:

| File | Purpose |
|------|---------|
| `data.json` | Main state (staff, tickets, calls, candidates, etc.) |
| `activity.jsonl` | Full history log for reports |
| `trusted-devices.json` | Device trust bindings for sign-in |
| `office-passcode.txt` | The 6-character office passcode |
| `it-key.txt` | IT Support key for administrative access |

**Important**: When the Hub starts fresh (Rehub), old demo data is saved as `data-before-1.1-demo.json`, not deleted.

## Manual Backup (Optional)

To create a manual backup before upgrading:

```powershell
# From the data folder (hobby-key location)
Copy-Item data.json data.json.backup
Copy-Item activity.jsonl activity.jsonl.backup
Copy-Item trusted-devices.json trusted-devices.json.backup
```

## Upgrade Process

### From Windows Installer (.exe)

1. Download the new installer from the official source
2. Run the installer – it replaces old files, preserving the data folder
3. The Hub restarts automatically (Windows service) or manually

### From Cloud Deployment

If running in cloud mode (`HUB_CLOUD=1`):

1. Upload the new version to `update-source.json` URL or use THE HUB UPDATE
2. IT clicks **Approve** in the IT page → `http://localhost:8787/it`
3. The Hub applies the new UI version

### Verification After Upgrade

Check the UI version:
```powershell
# In the data folder
type ui-live\index.html | findstr "hub-ui"
```

Or through the API:
```powershell
curl http://localhost:8787/api/ui-version
```

## Rollback Process

### Rollback Available When

Rollback works only if:
- A previous UI version exists in `ui-prev/index.html`
- The current version was deployed (not bundled-in)

### Using the API Endpoint (Recommended)

```powershell
# IT key required
curl -X POST http://localhost:8787/api/rollback -H "x-it-key: YOUR_IT_KEY"
```

### Manual Rollback

1. Stop the Hub service (or close the desktop app)
2. Navigate to the data folder
3. Swap the files:
   ```powershell
   # From PowerShell
   $live = "ui-live/index.html"
   $prev = "ui-prev/index.html"
   
   # Backup current version
   Copy-Item $live "index.html.rollback-d"
   
   # Swap
   Move-Item $live "index.html.temp"
   Move-Item $prev $live
   Remove-Item "index.html.temp"
   ```
4. Start the Hub – it will use the previous version

## Recovery From Problems

### Hub Won't Start

1. Check `data.json` is valid JSON:
   ```powershell
   node -e "JSON.parse(require('fs').readFileSync('data.json', 'utf8'))"
   ```
2. If corrupted, restore from `data.json.backup` (previous upgrade saves one)

### Device Won't Trust

If a device shows "sign in on a new device":
1. Go to Urgent hiring → Access (IT page)
2. Find the device in the list
3. Click "Approved" or "Remove"

### Admin Can't Access

If the real Admin account is locked:
1. Stop the Hub
2. Edit `data.json`:
   - Find the `staff` array
   - Find the entry with the same name as your Admin (non-@ email)
   - Ensure it has `role: "admin"` and `on: true`
3. Restart the Hub

## Data Migration (Office → Cloud)

When moving from an on-premise Hub to cloud:

1. Run on the office PC: `IT → Move to cloud`
2. Enter destination cloud Hub address and one-time code
3. The old Hub stops accepting new data (returns 410 Gone)
4. All vacancies, jobs, and records stay in the cloud Hub

The old PC's data folder can be archived or deleted after migration completes.

## Version History

- **v1.9.20**: Windows installer 1.9.20 (built on GitHub)
- **v1.9.19**: Previous production version

## Support

For issues not covered here, contact IT Support or check the Activity log: