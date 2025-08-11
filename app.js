// app.js (Version 7 - Final Polish)
const express = require('express');
const axios = require('axios');
const path = require('path');

const app = express();
const PORT = 5000;
const API_BASE_URL = 'http://localhost:3000';

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));

const stationIdCache = {};

async function getStationId(stationName) {
    if (stationIdCache[stationName]) return stationIdCache[stationName];
    try {
        const response = await axios.get(`${API_BASE_URL}/locations`, { params: { query: stationName } });
        if (response.data && response.data.length > 0) {
            const stationId = response.data[0].id;
            stationIdCache[stationName] = stationId;
            return stationId;
        }
        return null;
    } catch (error) {
        console.error(`Fehler beim Abrufen der ID für ${stationName}:`, error.message);
        return null;
    }
}

function parseConnectionString(text) {
    const dateMatch = text.match(/(\d{2}\.\d{2}\.\d{4})/);
    const originMatch = text.match(/von (.*?),\s*Abfahrt\s*(\d{2}:\d{2})/);
    const destMatch = text.match(/nach (.*?),(?:\s*Ankunft\s*\d{2}:\d{2})?/);
    const trainMatches = text.match(/mit\s+([A-Z]+\s*\d+)/g) || [];

    if (!dateMatch || !originMatch || trainMatches.length === 0) {
        return { error: "Analysefehler. Benötigt: Datum (dd.mm.yyyy), 'von [Ort], Abfahrt [HH:MM]' und 'mit [Zugnummer]'." };
    }

    return {
        date: dateMatch[1],
        departureTime: originMatch[2],
        originName: originMatch[1].trim(),
        destinationName: destMatch ? destMatch[1].trim() : "Unknown",
        targetTrain: trainMatches[trainMatches.length - 1].replace("mit ", "").replace(/\s/g, '')
    };
}

async function fetchPriceForSegment(originId, destId, departureTimeIso) {
    try {
        const response = await axios.get(`${API_BASE_URL}/journeys`, {
            params: { from: originId, to: destId, departure: departureTimeIso, results: 1, tickets: 'true' }
        });
        const journey = response.data?.journeys?.[0];
        return journey?.price?.amount ?? "Kein Preis";
    } catch (error) {
        return "API Fehler";
    }
}

app.get('/', (req, res) => {
    res.render('home', { error: null });
});

app.post('/results', async (req, res) => {
    const { connection_data } = req.body;
    const details = parseConnectionString(connection_data);
    if (details.error) return res.render('home', { error: details.error });

    const [originId, destId] = await Promise.all([
        getStationId(details.originName),
        getStationId(details.destinationName)
    ]);
    if (!originId || !destId) return res.render('home', { error: "Start- oder Zielbahnhof konnte nicht gefunden werden." });

    const localDepartureDate = new Date(`${details.date.split('.').reverse().join('-')}T${details.departureTime}:00`);
    const apiDepartureTime = localDepartureDate.toISOString();

    const searchProducts = {};
    if (details.targetTrain.startsWith('ICE')) searchProducts.ice = 'true';

    const searchParams = {
        from: originId, to: destId,
        departure: apiDepartureTime,
        results: 10, tickets: 'true', stopovers: 'true',
        ...searchProducts
    };

    let targetJourney;
    try {
        const response = await axios.get(`${API_BASE_URL}/journeys`, { params: searchParams });
        const allJourneys = response.data?.journeys || [];
        targetJourney = allJourneys.find(j =>
            j.legs.some(leg => leg.line && leg.line.name.replace(/\s/g, '') === details.targetTrain)
        );
    } catch (e) {
        return res.render('home', { error: `API Fehler bei der Reise-Suche: ${e.message}` });
    }

    if (!targetJourney) {
        return res.render('home', { error: `Konnte den Zug ${details.targetTrain} nicht finden.` });
    }

    const directPrice = targetJourney.price?.amount ?? "N/A";
    const mainLeg = targetJourney.legs.find(leg => leg.line && leg.line.name.replace(/\s/g, '') === details.targetTrain);

    // KORREKTUR 1: Filtere den Start- und Zielbahnhof aus der Liste der Zwischenstopps
    const allStops = mainLeg?.stopovers || [];
    const intermediateStops = allStops.filter(stop =>
        stop.stop.name !== details.originName && stop.stop.name !== mainLeg.destination.name
    );

    const combinations = [];
    for (const stop of intermediateStops) {
        const stopId = stop.stop.id;
        const [price1, price2] = await Promise.all([
            fetchPriceForSegment(originId, stopId, targetJourney.legs[0].departure),
            fetchPriceForSegment(stopId, destId, stop.departure)
        ]);

        let total = "N/A", saving = "N/A";
        // KORREKTUR 2: Runde die Ergebnisse auf 2 Dezimalstellen mit .toFixed(2)
        if (typeof price1 === 'number' && typeof price2 === 'number') {
            const totalNumber = price1 + price2;
            total = totalNumber.toFixed(2); // Runden für die Anzeige

            if (typeof directPrice === 'number') {
                const savingNumber = directPrice - totalNumber;
                saving = savingNumber.toFixed(2); // Runden für die Anzeige
            }
        }

        const formatTime = (isoTime) => new Date(isoTime).toLocaleTimeString('de-DE', {hour: '2-digit', minute:'2-digit'});
        const legDestination = targetJourney.legs[targetJourney.legs.length - 1];

        combinations.push({
            stopName: stop.stop.name,
            part1Str: `${details.originName} (${formatTime(targetJourney.legs[0].departure)}) → ${stop.stop.name} (${formatTime(stop.arrival)})`,
            part2Str: `${stop.stop.name} (${formatTime(stop.departure)}) → ${legDestination.destination.name} (${formatTime(legDestination.arrival)})`,
            price1, price2, total, saving
        });
    }

    res.render('results', { details, directPrice, combinations });
});

app.listen(PORT, () => {
    console.log(`Server läuft auf http://localhost:${PORT}`);
});
