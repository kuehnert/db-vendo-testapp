# app.py
from flask import Flask, render_template_string, request, redirect, url_for
import requests
import re
from datetime import datetime

# --- Konfiguration ---
API_BASE_URL = "http://localhost:3000"

app = Flask(__name__)

# --- Hilfsfunktionen & API-Kommunikation ---

station_id_cache = {}

def get_station_id(station_name):
    """Holt die ID für einen Stationsnamen und speichert sie im Cache."""
    if station_name in station_id_cache:
        return station_id_cache[station_name]
    try:
        response = requests.get(f"{API_BASE_URL}/locations", params={'query': station_name}, timeout=10)
        response.raise_for_status()
        locations = response.json()
        if locations and 'id' in locations[0]:
            station_id = locations[0]['id']
            station_id_cache[station_name] = station_id
            return station_id
        return None
    except requests.exceptions.RequestException:
        return None

def parse_connection_string(text):
    """Extrahiert Reisedaten aus dem DB-App-Text mit regulären Ausdrücken."""
    try:
        # Muster für Datum, Start/Ziel, Zeiten und Züge
        date_match = re.search(r'(\d{2}\.\d{2}\.\d{4})', text)
        origin_match = re.search(r'von (.*?),\s*Abfahrt\s*(\d{2}:\d{2})', text)
        dest_match = re.search(r'nach (.*?),\s*Ankunft\s*(\d{2}:\d{2})', text)
        # Findet alle Züge, wir nehmen den letzten (meist der ICE)
        train_matches = re.findall(r'mit\s+([A-Z]+\s*\d+)', text)

        if not all([date_match, origin_match, dest_match, train_matches]):
            return None, "Konnte die Eingabe nicht vollständig analysieren."

        # Konvertiere Datum ins richtige Format
        date_obj = datetime.strptime(date_match.group(1), '%d.%m.%Y')
        date_iso = date_obj.strftime('%Y-%m-%d')
        departure_time = origin_match.group(2)

        return {
            "date": date_iso,
            "departure_time": departure_time,
            "origin_name": origin_match.group(1).strip(),
            "destination_name": dest_match.group(1).strip(),
            "target_train": train_matches[-1].replace(" ", "") # z.B. "ICE857"
        }, None
    except Exception as e:
        return None, f"Analyse-Fehler: {e}"

def fetch_price_for_segment(origin_id, dest_id, departure_time_iso):
    """Fragt den Preis für ein einzelnes Segment ab."""
    params = {
        'from': origin_id, 'to': dest_id,
        'departure': departure_time_iso,
        'results': 1, 'tickets': 'true',
    }
    try:
        response = requests.get(f"{API_BASE_URL}/journeys", params=params, timeout=20)
        response.raise_for_status()
        data = response.json()
        if data.get('journeys') and data['journeys'][0].get('price'):
            return float(data['journeys'][0]['price']['amount'])
        return "Kein Preis"
    except Exception:
        return "API Fehler"

# --- HTML-Vorlagen ---

HOME_TEMPLATE = """
<!DOCTYPE html>
<html lang="de">
<head>
    <meta charset="UTF-8">
    <title>DB Preis-Stückelung</title>
    <style>
        body { font-family: sans-serif; margin: 2em; background-color: #f4f4f4; color: #333; }
        .container { max-width: 800px; margin: auto; background: white; padding: 2em; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
        h1 { color: #d90429; }
        textarea { width: 100%; min-height: 150px; font-size: 1em; padding: 10px; border-radius: 4px; border: 1px solid #ccc; }
        button { background-color: #2b2d42; color: white; padding: 12px 20px; border: none; border-radius: 4px; font-size: 1.1em; cursor: pointer; margin-top: 1em; }
        button:hover { background-color: #d90429; }
        .error { color: red; font-weight: bold; margin-top: 1em; }
    </style>
</head>
<body>
    <div class="container">
        <h1>DB Preis-Stückelungs-Rechner</h1>
        <p>Kopiere hier die Verbindungsdetails aus deiner DB-App hinein:</p>
        <form action="/results" method="post">
            <textarea name="connection_data" placeholder="z.B. Verbindung am Mo. 06.10.2025 • von Opladen, Abfahrt 09:43 Uhr ..."></textarea>
            <button type="submit">Preise berechnen</button>
        </form>
        {% if error %}
            <p class="error">{{ error }}</p>
        {% endif %}
    </div>
</body>
</html>
"""

RESULTS_TEMPLATE = """
<!DOCTYPE html>
<html lang="de">
<head>
    <meta charset="UTF-8">
    <title>Ergebnisse der Preis-Stückelung</title>
    <style>
        /* ... (gleiche Styles wie in der vorherigen Version) ... */
        body { font-family: sans-serif; line-height: 1.6; margin: 2em; background-color: #f4f4f4; color: #333; }
        h1, h2, h3 { color: #d90429; }
        table { width: 100%; border-collapse: collapse; margin-top: 20px; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }
        th, td { border: 1px solid #ddd; padding: 12px; text-align: left; }
        th { background-color: #2b2d42; color: white; }
        tr:nth-child(even) { background-color: #edf2f4; }
        code { background-color: #e0e0e0; padding: 3px 5px; border-radius: 4px; }
        .info-box { background-color: #fff; padding: 20px; border-radius: 8px; margin-bottom: 2em; }
        .price { text-align: right; }
        .saving-pos { color: green; font-weight: bold; }
        .saving-neg { color: red; }
        .error { color: #d90429; }
    </style>
</head>
<body>
    <div class="info-box">
        <h1>Ergebnisse für deine Reise</h1>
        <h3>Analysierte Verbindung</h3>
        <p>
            Von <b>{{ details.origin_name }}</b> nach <b>{{ details.destination_name }}</b> am <b>{{ details.date }}</b><br>
            Gefiltert nach Zug: <b>{{ details.target_train }}</b>
        </p>
        <h3>Direktverbindung:
            <span class="{{ 'error' if not direct_price is number }}">
                {% if direct_price is number %}{{ "%.2f"|format(direct_price) }} €{% else %}{{ direct_price }}{% endif %}
            </span>
        </h3>
    </div>

    <h2>Preis-Kombinationen mit einem Zwischenstopp</h2>
    <table>
        <thead>
            <tr>
                <th>Zwischenstopp</th>
                <th>Teilstrecke</th>
                <th class="price">Preis</th>
                <th class="price">Gesamt</th>
                <th class="price">Ersparnis</th>
            </tr>
        </thead>
        <tbody>
            {% for combo in combinations %}
            <tr>
                <td rowspan="2" style="vertical-align: middle;"><b>{{ combo.stop_name }}</b></td>
                <td>{{ combo.part1_str }}</td>
                <td class="price {{ 'error' if not combo.price1 is number }}">{{ "%.2f €"|format(combo.price1) if combo.price1 is number else combo.price1 }}</td>
                <td rowspan="2" style="vertical-align: middle;" class="price">
                    {% if combo.total is number %}<b>{{ "%.2f €"|format(combo.total) }}</b>{% else %}{{ combo.total }}{% endif %}
                </td>
                <td rowspan="2" style="vertical-align: middle;" class="price">
                    {% if combo.saving is number %}
                        <span class="{{ 'saving-pos' if combo.saving > 0 else 'saving-neg' }}">
                            {{ "%.2f €"|format(combo.saving) }}
                        </span>
                    {% else %}
                        {{ combo.saving }}
                    {% endif %}
                </td>
            </tr>
            <tr>
                <td>{{ combo.part2_str }}</td>
                <td class="price {{ 'error' if not combo.price2 is number }}">{{ "%.2f €"|format(combo.price2) if combo.price2 is number else combo.price2 }}</td>
            </tr>
            {% endfor %}
        </tbody>
    </table>
    <a href="/">Neue Suche</a>
</body>
</html>
"""

# --- Web-Routen ---

@app.route('/')
def home():
    return render_template_string(HOME_TEMPLATE)

@app.route('/results', methods=['POST'])
def results():
    connection_data = request.form.get('connection_data')
    if not connection_data:
        return render_template_string(HOME_TEMPLATE, error="Bitte gib Verbindungsdaten ein.")

    details, error = parse_connection_string(connection_data)
    if error:
        return render_template_string(HOME_TEMPLATE, error=error)

    # --- Finde die exakte Reise und ihre Zwischenhalte ---
    origin_id = get_station_id(details['origin_name'])
    dest_id = get_station_id(details['destination_name'])
    if not origin_id or not dest_id:
        return render_template_string(HOME_TEMPLATE, error="Start- oder Zielbahnhof nicht gefunden.")

    params = {
        'from': origin_id, 'to': dest_id,
        'departure': f"{details['date']}T{details['departure_time']}",
        'results': 5, 'tickets': 'true',
    }
    try:
        response = requests.get(f"{API_BASE_URL}/journeys", params=params)
        response.raise_for_status()
        journeys_data = response.json()
    except Exception as e:
        return render_template_string(HOME_TEMPLATE, error=f"Fehler bei der API-Abfrage: {e}")

    # Finde die korrekte Reise durch Abgleich des Zugnamens
    target_journey = None
    for journey in journeys_data.get('journeys', []):
        for leg in journey.get('legs', []):
            if leg.get('line') and details['target_train'] in leg['line']['name'].replace(" ", ""):
                target_journey = journey
                break
        if target_journey:
            break

    if not target_journey:
        return render_template_string(HOME_TEMPLATE, error=f"Keine Reise mit dem Zug {details['target_train']} zur angegebenen Zeit gefunden.")

    # --- Wir haben die Reise! Jetzt Preise für Segmente berechnen. ---
    direct_price = float(target_journey['price']['amount']) if target_journey.get('price') else "N/A"

    # Filtere relevante Zwischenhalte (nur die, die zum Haupt-Zug gehören)
    main_leg_stops = []
    for leg in target_journey['legs']:
        if leg.get('line') and details['target_train'] in leg['line']['name'].replace(" ", ""):
            if leg.get('stopovers'):
                main_leg_stops.extend(leg['stopovers'])

    combinations = []
    # Ignoriere den letzten Halt, da er das Ziel ist.
    for stop in main_leg_stops[:-1]:
        stop_name = stop['stop']['name']

        # Zeiten formatieren
        ab_start = datetime.fromisoformat(target_journey['legs'][0]['departure']).strftime('%H:%M')
        an_stop = datetime.fromisoformat(stop['arrival']).strftime('%H:%M')
        ab_stop = datetime.fromisoformat(stop['departure']).strftime('%H:%M')
        an_ziel = datetime.fromisoformat(target_journey['legs'][-1]['arrival']).strftime('%H:%M')

        # Preise abfragen
        price1 = fetch_price_for_segment(origin_id, stop['stop']['id'], target_journey['legs'][0]['departure'])
        price2 = fetch_price_for_segment(stop['stop']['id'], dest_id, stop['departure'])

        total_price, saving = "N/A", "N/A"
        if isinstance(price1, float) and isinstance(price2, float):
            total_price = round(price1 + price2, 2)
            if isinstance(direct_price, float):
                saving = round(direct_price - total_price, 2)

        combinations.append({
            'stop_name': stop_name,
            'part1_str': f"{details['origin_name']} ({ab_start}) → {stop_name} ({an_stop})",
            'part2_str': f"{stop_name} ({ab_stop}) → {details['destination_name']} ({an_ziel})",
            'price1': price1, 'price2': price2,
            'total': total_price, 'saving': saving
        })

    return render_template_string(RESULTS_TEMPLATE, details=details, direct_price=direct_price, combinations=combinations)


if __name__ == '__main__':
    # Stelle sicher, dass db-vendo-client auf http://localhost:3000 läuft!
    app.run(host='0.0.0.0', port=5000, debug=True)
