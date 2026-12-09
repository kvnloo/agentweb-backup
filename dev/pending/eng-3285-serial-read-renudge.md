## ENG-3285: Re-fire escalated serial-read nudge (2026-12-09)

The ENG-2863 batch-lookups nudge fired once per turn; prod session 022db146 ignored it and spent 30 one-search steps into the 40-step cap before its required `update_lead_status`. It now re-fires every further `SERIAL_READ_THRESHOLD` single-read steps (max 3 per turn) with an escalated stop-researching message that names the scheduled run's uncalled required tools.
