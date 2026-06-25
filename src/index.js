import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const SPOTS = {
	// --- Gold Coast (QLD) ---
	"Currumbin Alley": "5842041f4e65fad6a7708c2e", // home break
	"Snapper Rocks": "5842041f4e65fad6a7708be5",
	"Rainbow Bay": "584204204e65fad6a77092db",
	"Greenmount": "5aea4194cd9646001ab81b0f",
	"Kirra Point": "5842041f4e65fad6a7708be9",
	"Duranbah (D-Bah)": "5842041f4e65fad6a7708c11",
	"Palm Beach": "584204204e65fad6a77092d6",
	"Burleigh Heads": "5842041f4e65fad6a7708be8",
	// --- Northern NSW ---
	"Fingal Head": "584204204e65fad6a77092e0",
	"Kingscliff": "584204204e65fad6a77092e4",
	"Cabarita": "5842041f4e65fad6a7708be3",
	"The Pass (Byron Bay)": "5842041f4e65fad6a7708bef",
	"Wategos": "584204204e65fad6a77092f2",
	"Lennox Head": "5842041f4e65fad6a7708bf2",
};

const SURFLINE_BASE = "https://services.surfline.com/kbyg/spots/forecasts";
const UNITS =
	"units[waveHeight]=M&units[swellHeight]=M&units[windSpeed]=KPH&units[temperature]=C&units[tideHeight]=M";

function resolveSpot(name) {
	const q = name.trim().toLowerCase();
	const keys = Object.keys(SPOTS);
	const exact = keys.find((k) => k.toLowerCase() === q);
	if (exact) return exact;
	const partial = keys.find(
		(k) => k.toLowerCase().includes(q) || q.includes(k.toLowerCase().split(" (")[0]),
	);
	return partial ?? null;
}

async function fetchJson(url) {
	const res = await fetch(url, { headers: { "User-Agent": "surfline-mcp/1.0 (personal use)" } });
	if (!res.ok) throw new Error(`Surfline API ${res.status} for ${url}`);
	return res.json();
}

function fmtTime(ts, utcOffset) {
	const d = new Date((ts + utcOffset * 3600) * 1000);
	const hh = String(d.getUTCHours()).padStart(2, "0");
	const mm = String(d.getUTCMinutes()).padStart(2, "0");
	return `${hh}:${mm}`;
}

function closestToNow(arr) {
	if (!arr || arr.length === 0) return undefined;
	const now = Date.now() / 1000;
	return arr.reduce((best, cur) =>
		Math.abs(cur.timestamp - now) < Math.abs(best.timestamp - now) ? cur : best,
	);
}

const COMPASS = ["N","NNE","NE","ENE","E","ESE","SE","SSE","S","SSW","SW","WSW","W","WNW","NW","NNW"];
function deg2compass(deg) { return COMPASS[Math.round(deg / 22.5) % 16]; }

async function buildReport(spotName, spotId) {
	const [wave, wind, rating, conditions] = await Promise.all([
		fetchJson(`${SURFLINE_BASE}/wave?spotId=${spotId}&days=1&intervalHours=1&${UNITS}`),
		fetchJson(`${SURFLINE_BASE}/wind?spotId=${spotId}&days=1&intervalHours=1&${UNITS}`),
		fetchJson(`${SURFLINE_BASE}/rating?spotId=${spotId}&days=1&intervalHours=1`),
		fetchJson(`${SURFLINE_BASE}/conditions?spotId=${spotId}&days=1&${UNITS}`).catch(() => null),
	]);

	const offset = wave?.associated?.utcOffset ?? wave?.data?.wave?.[0]?.utcOffset ?? 10;
	const waveUnit = wave?.associated?.units?.waveHeight ?? "M";
	const windUnit = wind?.associated?.units?.windSpeed ?? "KPH";

	const w = closestToNow(wave?.data?.wave ?? []);
	const wd = closestToNow(wind?.data?.wind ?? []);
	const rt = closestToNow(rating?.data?.rating ?? []);

	const lines = [`🌊 ${spotName} — current conditions`];

	if (w?.surf) {
		const min = w.surf.min?.toFixed?.(1) ?? w.surf.min;
		const max = w.surf.max?.toFixed?.(1) ?? w.surf.max;
		const rel = w.surf.humanRelation ? ` (${w.surf.humanRelation})` : "";
		lines.push(`Surf: ${min}–${max} ${waveUnit}${rel}`);
	}
	if (rt?.rating) {
		lines.push(`Rating: ${rt.rating.key ?? ""}${rt.rating.value != null ? ` (${rt.rating.value}/5)` : ""}`.trim());
	}
	if (wd) {
		const dir = wd.direction != null ? `${deg2compass(wd.direction)} (${Math.round(wd.direction)}°)` : "";
		const type = wd.directionType ? ` ${wd.directionType.toLowerCase()}` : "";
		const gust = wd.gust != null ? `, gusting ${Math.round(wd.gust)}` : "";
		lines.push(`Wind: ${Math.round(wd.speed)} ${windUnit} ${dir}${type}${gust}`);
	}
	const swells = (w?.swells ?? []).filter((s) => s && s.height > 0);
	if (swells.length) {
		const swellUnit = wave?.associated?.units?.swellHeight ?? "M";
		const parts = swells.slice(0, 3).map(
			(s) => `${s.height?.toFixed?.(1) ?? s.height}${swellUnit} @ ${Math.round(s.period)}s from ${deg2compass(s.direction)}`,
		);
		lines.push(`Swell: ${parts.join("; ")}`);
	}

	const cond = conditions?.data?.conditions?.[0];
	if (cond) {
		if (cond.headline) lines.push(`\nForecaster: ${cond.headline}`);
		if (cond.observation) lines.push(cond.observation);
		const am = cond.am, pm = cond.pm;
		if (am?.rating || pm?.rating) {
			const amTxt = am?.rating ? `AM ${am.rating}` : "";
			const pmTxt = pm?.rating ? `PM ${pm.rating}` : "";
			lines.push([amTxt, pmTxt].filter(Boolean).join(" · "));
		}
	}

	lines.push(`\n(All times in spot-local time, UTC+${offset}.)`);
	return lines.join("\n");
}

function getServer() {
	const server = new McpServer({ name: "Surfline — Gold Coast & Northern NSW", version: "1.0.0" });

	server.tool(
		"list_spots",
		"List all surf spots this server can report on (Gold Coast & Northern NSW).",
		{},
		async () => ({
			content: [{ type: "text", text: "Available spots:\n" + Object.keys(SPOTS).map((s) => `• ${s}`).join("\n") }],
		}),
	);

	server.tool(
		"get_surf_report",
		"Get the current surf report for a spot: surf height, star rating, wind, swell breakdown and forecaster notes. Pass a spot name like 'Currumbin Alley' or 'Snapper'.",
		{ spot: z.string().describe("Surf spot name, e.g. 'Currumbin Alley'") },
		async ({ spot }) => {
			const key = resolveSpot(spot);
			if (!key) {
				return { content: [{ type: "text", text: `Unknown spot "${spot}". Known spots: ${Object.keys(SPOTS).join(", ")}.` }] };
			}
			try {
				const report = await buildReport(key, SPOTS[key]);
				return { content: [{ type: "text", text: report }] };
			} catch (e) {
				return { content: [{ type: "text", text: `Error fetching ${key}: ${e.message}` }] };
			}
		},
	);

	server.tool(
		"get_tides",
		"Get today's tide schedule (high/low times and heights, in meters) for a named spot.",
		{ spot: z.string().describe("Surf spot name, e.g. 'Currumbin Alley'") },
		async ({ spot }) => {
			const key = resolveSpot(spot);
			if (!key) return { content: [{ type: "text", text: `Unknown spot "${spot}".` }] };
			try {
				const data = await fetchJson(`${SURFLINE_BASE}/tides?spotId=${SPOTS[key]}&days=1&${UNITS}`);
				const offset = data?.associated?.utcOffset ?? 10;
				const unit = data?.associated?.units?.tideHeight ?? "M";
				const tides = (data?.data?.tides ?? []).filter((t) => t.type === "HIGH" || t.type === "LOW");
				const lines = tides.map(
					(t) => `${t.type === "HIGH" ? "▲ High" : "▼ Low"}  ${fmtTime(t.timestamp, offset)}  ${t.height?.toFixed?.(2) ?? t.height} ${unit}`,
				);
				return { content: [{ type: "text", text: `🌅 Tides — ${key} (UTC+${offset})\n` + lines.join("\n") }] };
			} catch (e) {
				return { content: [{ type: "text", text: `Error: ${e.message}` }] };
			}
		},
	);

	server.tool(
		"get_best_spot",
		"Compare all spots right now and rank them by Surfline's star rating, so you can see where it's best.",
		{},
		async () => {
			const entries = Object.entries(SPOTS);
			const results = await Promise.all(
				entries.map(async ([name, id]) => {
					try {
						const [rating, wave] = await Promise.all([
							fetchJson(`${SURFLINE_BASE}/rating?spotId=${id}&days=1&intervalHours=1`),
							fetchJson(`${SURFLINE_BASE}/wave?spotId=${id}&days=1&intervalHours=1&${UNITS}`),
						]);
						const rt = closestToNow(rating?.data?.rating ?? []);
						const w = closestToNow(wave?.data?.wave ?? []);
						const unit = wave?.associated?.units?.waveHeight ?? "M";
						return {
							name,
							value: rt?.rating?.value ?? -1,
							key: rt?.rating?.key ?? "n/a",
							surf: w?.surf != null ? `${w.surf.min?.toFixed?.(1) ?? w.surf.min}–${w.surf.max?.toFixed?.(1) ?? w.surf.max} ${unit}` : "?",
						};
					} catch {
						return { name, value: -1, key: "error", surf: "?" };
					}
				}),
			);
			results.sort((a, b) => b.value - a.value);
			const text = "🏄 Spots ranked by current rating:\n" + results.map(
				(r, i) => `${i + 1}. ${r.name} — ${r.key}${r.value >= 0 ? ` (${r.value}/5)` : ""}, surf ${r.surf}`,
			).join("\n");
			return { content: [{ type: "text", text }] };
		},
	);

	return server;
}

const app = express();
app.use(express.json());

app.get("/", (_req, res) => {
	res.type("text/plain").send("Surfline MCP server is running. MCP endpoint: POST /mcp");
});

app.post("/mcp", async (req, res) => {
	try {
		const server = getServer();
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
		res.on("close", () => { transport.close(); server.close(); });
		await server.connect(transport);
		await transport.handleRequest(req, res, req.body);
	} catch (err) {
		console.error("MCP request error:", err);
		if (!res.headersSent) {
			res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
		}
	}
});

const methodNotAllowed = (_req, res) =>
	res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server)." }, id: null });
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => { console.log(`Surfline MCP server listening on :${PORT} (POST /mcp)`); });
