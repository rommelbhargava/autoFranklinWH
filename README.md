# FranklinWH Cloudy-Day Charger

A self-contained Node.js web server and Home Assistant companion that optimizes your FranklinWH battery charging for cloudy days by buying cheap utility power (TOU or dynamic pricing) and storing it ahead of low-solar days.

## Features
- **Local Network Web Dashboard:** Binds to `0.0.0.0:8787` so you can open it from your PC, phone, tablet, or embed it in a Home Assistant Webpage card.
- **FranklinWH Cloud API + Demo Mode:** Starts in safe **Demo / Dry-Run** mode so you can test forecasts, rate windows, and charging decisions before enabling live mode switching.
- **Solar & Cloud-Cover Forecasts:** Supports **Open-Meteo** (free, no API key), **Forecast.Solar**, and **Solcast**.
- **Utility Rate Awareness:** Supports fixed **Time-of-Use (TOU)** schedules as well as dynamic pricing (**ComEd**, **Amber**, **Octopus Agile**, or custom JSON).
- **Home Assistant Bridge:** Optionally pushes computed sensors (`target_soc`, `cloudy_day_ahead`, `solar_forecast_tomorrow`, `utility_price`, `battery_soc_bridge`) to Home Assistant via its REST API, and provides ready-to-copy `rest_command` YAML.

## Quick Start
1. Double-click `start.bat` or run:
   ```powershell
   node src/server.js
   ```
2. Open one of the printed URLs in your browser (e.g. `http://localhost:8787` or `http://<your-PC-LAN-IP>:8787`).
3. Configure your location, solar array size (`kWp`), utility rates, and FranklinWH credentials in the **Configuration** panel.
4. Once you've verified the dry-run recommendations, check **Enable Live Auto-Control** and save.

## Accessing from Other Devices on Your Local Network
If another device on your Wi-Fi/LAN (or Home Assistant) cannot reach port `8787`, allow Node.js or TCP port `8787` through Windows Defender Firewall for Private networks.

## Running Tests
```powershell
node --test tests/*.test.js
```
