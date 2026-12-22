# autoFranklinWH

A local-network dashboard and smart battery charging planner for **FranklinWH** home battery systems on **SDG&E TOU-5** (`Electric Service - Solar Billing Plan`).

It combines live FranklinWH telemetry, **Open-Meteo** solar & weather forecasting, and a **just-in-time** grid charging planner so your solar array gets every chance to charge the battery before buying off-peak or super-off-peak grid power.

![autoFranklinWH Dashboard](docs/screenshots/dashboard.png)

---

## Features

- **Real-Time Battery & Power Flow:** View live State of Charge (SoC), projected daily peak SoC, solar generation, grid import/export, battery charge/discharge, and home load.
- **Selectable SDG&E TOU-5 Windows:** Displays your TOU-5 periods and buy/sell rates on an interactive 24-hour timeline. Click the timeline or expand **Schedule & Window Targets** to enable grid charging per window with **Auto (Forecast)** or **Manual %** targets (or `0%` to discharge).
- **Just-in-Time Charging (`5.0 kW`):** Calculates the latest start time before a charging window ends so solar charges the battery first, minimizing unnecessary grid purchases.
- **Solar & Weather Forecast:** Uses free [Open-Meteo](https://open-meteo.com/) forecasts (no API key required) for hourly temperature, cloud cover, sunrise/sunset times, and remaining solar kWh.
- **5-Minute History & Forecast Chart:** Inspect 5-minute resolution history for Load, Solar, Grid Buy, Battery SoC, previous-day comparison, and forecasted SoC.
- **Formula & ML Prediction Modes:** Start immediately with the built-in formula model, or backfill up to 30 days of data and train a local ML model from the **Settings** modal.
- **Safety Guard (Dry-Run & Mode Lock):** Starts in **Dry-Run** mode by default. When **Live Auto-Control** is enabled, automation only runs while FranklinWH is set to **Self-Consumption (`5%` reserve)**—manual overrides in the FranklinWH app pause the planner immediately.
- **Local Network (LAN) Access:** Accessible from any PC, tablet, or phone on your home network, with Light and Dark themes.

---

## Screenshots

### Schedule & Window Targets
Configure per-window grid charging targets (**Auto** forecast or **Manual %**) and sunset SoC goals directly from the timeline or expandable window list:

![Schedule & Window Targets](docs/screenshots/schedule-targets.png)

### Interactive Logic Flowchart
Inspect the live decision flow from App Guard through TOU-5 Window, Solar + Load, Super Off-Peak EV Hold, and Just-In-Time (JIT) charging:

![Logic Flowchart](docs/screenshots/logic-dag.png)

### 5-Minute Energy & Battery History
Compare today's and yesterday's load, solar generation, grid purchases, battery SoC, and projected SoC curve:

![Energy & Battery History](docs/screenshots/history-chart.png)

### Settings & ML Training
Configure your battery capacity, solar array size (`kWp`), coordinates, FranklinWH account mode (**Demo / Simulator** or **FranklinWH Cloud API**), and local ML model training:

![Settings Modal](docs/screenshots/settings-modal.png)

---

## Requirements

- **Node.js `>= 20.0.0`** (uses built-in Node.js modules only—**no `npm install` or external packages required**)
- **Python 3** *(optional)* — required only if using `python server.py` or `start.bat` as the `0.0.0.0:8787` LAN proxy wrapper
- **Internet access** — for Open-Meteo weather/solar forecasts and FranklinWH Cloud API (if using live mode)
- **FranklinWH Account & aGate Gateway ID** *(optional)* — you can explore the full dashboard immediately in **Demo / Simulator** mode without credentials

---

## Installation & Quick Start

1. **Clone the repository:**
   ```bash
   git clone https://github.com/rommelbhargava/autoFranklinWH.git
   cd autoFranklinWH
   ```

2. **Start the server:**

   **Option A — Windows Batch Launcher (recommended on Windows):**
   Double-click `start.bat` (runs `python server.py` and prints your local and LAN URLs).

   **Option B — Python LAN Proxy (macOS / Linux / Windows):**
   ```bash
   python server.py
   ```

   **Option C — Node.js Direct (no Python required):**
   ```bash
   npm start
   # or: node src/server.js
   ```

3. **Open the dashboard:**
   Visit `http://localhost:8787` in your browser (or `http://<your-PC-LAN-IP>:8787` from another device on your local network).

---

## First-Time Configuration

On first launch, `data/config.json` is automatically created in **Demo / Simulator** mode with **Live Auto-Control** disabled (**Dry-Run**).

1. Click **Settings** in the top-right bar.
2. Under **System & Solar Forecast**, enter your:
   - **Battery Capacity (kWh)** (e.g., `13.6` per aPower unit)
   - **Max Charge Rate (kW)** (e.g., `5.0`)
   - **Solar Array Size (kWp)** and **Latitude / Longitude** (used for Open-Meteo solar forecasts)
3. Under **FranklinWH Account**, switch **Connection Mode** from `Demo / Simulator` to `FranklinWH Cloud API`, then enter your FranklinWH **Email**, **Password**, and **Gateway ID (aGate Serial)**.
4. Click **Save Settings & Re-Evaluate**.
5. Verify the planner's recommendations in **Dry-Run** mode first, then check **Live Auto-Control** in the **Charging Planner** card when ready.
   > **Important:** Ensure your FranklinWH system is in **Self-Consumption** mode with a **5% reserve** so the safety guard allows automated switching.

---

## Running Tests

```bash
npm test
# or: node --test tests/*.test.js
```

---

## Project Structure

```text
autoFranklinWH/
├── public/          # Frontend dashboard (HTML, CSS, vanilla JS)
├── src/             # Node.js backend, FranklinWH client, Open-Meteo forecast, planner, ML trainer
├── tests/           # Node.js built-in test suite
├── docs/screenshots # README screenshots
├── server.py        # Python LAN proxy (0.0.0.0:8787 -> 127.0.0.1:8788)
├── start.bat        # Windows launcher
└── package.json     # Node.js metadata and scripts (zero external dependencies)
```
