// app.js (Version 10 - Robust Train Name Parsing)
const express = require('express');
const axios =require('axios');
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
        return null;
    }
}

function parseConnectionString(text) {
    const dateMatch = text.match(/(\d{2}\.\d{2}\.\d{4})/);
    const originMatch = text.match(/von (.*?),\s*Abfahrt\s*(\d{2}:\d{2})/);
    const destMatch = text.match(/nach (.*?),\s*Ankunft\s*(\d{2}:\d{2})/);
    const trainMatches = text.match(/mit\s+([A-Z]+\s*\d+)/g) || [];

    if (!dateMatch || !originMatch || !destMatch || trainMatches.length === 0) {
        return { error: "Analysefehler. Benötigt: Datum, 'von [Ort], Abfahrt [HH:MM]', 'nach [Ort], Ankunft [HH:MM]' und mind. eine Zugnummer." };
    }

    const targetTrains = trainMatches.map(m => m.replace('mit ', '').replace(/\s/g, ''));

    return {
        date: dateMatch[1],
        departureTime: originMatch[2],
        originName: originMatch[1].trim(),
        destinationName: destMatch[1].trim(),
        arrivalTime: destMatch[2],
        targetTrains: targetTrains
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

    const searchParams = {
        from: originId, to: destId,
        departure: apiDepartureTime,
        results: 10, tickets: 'true', stopovers: 'true',
    };

    let targetJourney;
    try {
        const response = await axios.get(`${API_BASE_URL}/journeys`, { params: searchParams });
        const allJourneys = response.data?.journeys || [];
        targetJourney = allJourneys.find(j =>
            details.targetTrains.some(trainName =>
                j.legs.some(leg => leg.line && leg.line.name.replace(/\s/g, '') === trainName)
            )
        );
    } catch (e) {
        return res.render('home', { error: `API Fehler bei der Reise-Suche: ${e.message}` });
    }

    if (!targetJourney) {
        return res.render('home', { error: `Konnte keine passende Verbindung mit den Zügen ${details.targetTrains.join(', ')} finden.` });
    }

    const directPrice = targetJourney.price?.amount ?? "N/A";
    const potentialSplitPoints = new Map();

    targetJourney.legs.forEach((leg, index) => {
        if (index < targetJourney.legs.length - 1) {
            const transferStation = leg.destination;
            const departureForNextSegment = targetJourney.legs[index + 1].departure;
            potentialSplitPoints.set(transferStation.id, { id: transferStation.id, name: transferStation.name, departureForNextSegment: departureForNextSegment });
        }
        const isLongDistance = leg.line && ['nationalExpress', 'national'].includes(leg.line.product);
        if (isLongDistance && leg.stopovers) {
            leg.stopovers.forEach(stop => {
                if (!potentialSplitPoints.has(stop.stop.id)) {
                    potentialSplitPoints.set(stop.stop.id, { id: stop.stop.id, name: stop.stop.name, departureForNextSegment: stop.departure });
                }
            });
        }
    });

    const finalDestinationName = targetJourney.legs[targetJourney.legs.length - 1].destination.name;
    const intermediateStops = Array.from(potentialSplitPoints.values())
        .filter(stop => stop.name !== details.originName && stop.name !== finalDestinationName);

    const combinations = [];
    for (const stop of intermediateStops) {
        const [price1, price2] = await Promise.all([
            fetchPriceForSegment(originId, stop.id, targetJourney.legs[0].departure),
            fetchPriceForSegment(stop.id, destId, stop.departureForNextSegment)
        ]);

        let total = "N/A", saving = "N/A";
        if (typeof price1 === 'number' && typeof price2 === 'number') {
            const totalNumber = price1 + price2;
            total = totalNumber.toFixed(2);
            if (typeof directPrice === 'number') {
                const savingNumber = directPrice - totalNumber;
                saving = savingNumber.toFixed(2);
            }
        }

        let trainName1 = 'N/A', trainName2 = 'N/A';
        const legForPart1 = targetJourney.legs.find(l => l.stopovers?.some(s => s.stop.id === stop.id) || l.destination.id === stop.id);
        // KORREKTUR: Defensiv auf 'leg.line' und 'leg.line.name' prüfen
        if (legForPart1 && legForPart1.line && legForPart1.line.name) {
            trainName1 = legForPart1.line.name;
        }

        const legForPart2_transfer = targetJourney.legs.find(l => l.origin.id === stop.id);
        // KORREKTUR: Auch hier defensiv prüfen
        if (legForPart2_transfer && legForPart2_transfer.line && legForPart2_transfer.line.name) {
            trainName2 = legForPart2_transfer.line.name;
        } else if (legForPart1 && legForPart1.line && legForPart1.line.name) {
            // Fallback, wenn es kein Umstieg ist, sondern ein normaler Zwischenhalt
            trainName2 = legForPart1.line.name;
        }

        const formatTime = (isoTime) => new Date(isoTime).toLocaleTimeString('de-DE', {hour: '2-digit', minute:'2-digit'});
        let arrivalAtStop = "";
        const legWithStop = targetJourney.legs.find(l => l.stopovers?.some(s => s.stop.id === stop.id));
        if (legWithStop) {
            arrivalAtStop = formatTime(legWithStop.stopovers.find(s => s.stop.id === stop.id).arrival);
        } else {
            const previousLeg = targetJourney.legs.find(l => l.destination.id === stop.id);
            if(previousLeg) arrivalAtStop = formatTime(previousLeg.arrival);
        }

        combinations.push({
            stopName: stop.name,
            part1Str: `${details.originName} (${formatTime(targetJourney.legs[0].departure)}) → ${stop.name} (${arrivalAtStop})`,
            part2Str: `${stop.name} (${formatTime(stop.departureForNextSegment)}) → ${finalDestinationName} (${formatTime(targetJourney.legs[targetJourney.legs.length-1].arrival)})`,
            price1, price2, total, saving,
            trainName1: trainName1.trim(),
            trainName2: trainName2.trim()
        });
    }

    res.render('results', { details, directPrice, combinations });
});

app.listen(PORT, () => {
    console.log(`Server läuft auf http://localhost:${PORT}`);
});
