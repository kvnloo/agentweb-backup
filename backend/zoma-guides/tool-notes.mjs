// Fix: "Finish the tool descriptions". Adds which tool to use instead. Names and inputs stay the same.
//   const tools = withNotes(existingTools);
// node tool-notes.mjs   checks the notes against the live tool list.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
export const NOTES = JSON.parse(fs.readFileSync(new URL("tool-notes.json", import.meta.url), "utf8"));
export const withNotes = tools => tools.map(t => NOTES[t.name] && !t.description.includes(NOTES[t.name]) ? { ...t, description: `${t.description.trim()} ${NOTES[t.name]}` } : t);
export function check(tools) {
  const names = tools.map(t => t.name), mentions = t => names.some(n => n !== t.name && t.description.includes(n));
  const known = /\b(?:zoma|ads|meta|google|linkedin|x|call|get|list)_[a-z_]+\b/g;
  return {
    missingAlternative: withNotes(tools).filter(t => !mentions(t)).map(t => t.name),
    unknownTools: [...new Set(Object.values(NOTES).flatMap(n => n.match(known) || []))].filter(n => !names.includes(n)),
    notesForMissingTools: Object.keys(NOTES).filter(n => !names.includes(n))
  };
}
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const r = await fetch("https://api.agentweb.pro/api/meta-toolkit/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
  const { tools } = (await r.json()).result;
  console.log(tools.length, "live tools. Before:", check(tools.map(t => t)).missingAlternative.length === 0 ? "notes cover them all." : "", check(tools));
}
