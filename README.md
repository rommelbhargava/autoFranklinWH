# autoFranklinWH

A local-network dashboard and smart battery charger for **FranklinWH** systems on **SDG&E TOU-5** (`Electric Service - Solar Billing Plan`).

## Features
- **Local Network Access:** Runs via Python (`python server.py`) on `0.0.0.0:8787` (forwarding to the local Node backend) so you can access it from your PC, iPad, or phone.
- **Selectable SDG&E TOU-5 Windows:** Displays your live TOU-5 schedule and buy/sell rates; click any row to enable grid buying and set its **Auto (Forecast)** or **Manual %** target.
- **Just-in-Time Charging (`5.0 kW`):** Calculates the latest start time before a window ends so solar gets first chance to charge before buying grid power.
- **Safety Guard:** Automation only runs when FranklinWH is set to **Self-Consumption (`5%` reserve)**—manual overrides in the app or dashboard pause the planner immediately.
- **Weather & 5-Minute History:** Live Open-Meteo weather + solar-to-sunset projection, plus a unified 5-minute resolution chart with date arrows.

## Quick Start
1. Double-click `start.bat` or run:
   ```powershell
   python server.py
   ```
2. Open `http://localhost:8787` (or `http://<your-PC-LAN-IP>:8787` on your local network).
3. Click **Settings** in the top bar to enter your FranklinWH credentials, gateway ID, and solar array size (`kWp`).
4. Toggle **Live Auto-Control** in the **Charging Planner** card when ready.

## Running Tests
```powershell
node --test tests/*.test.js
```
