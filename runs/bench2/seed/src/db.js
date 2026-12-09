// In-memory store with async latency, like a real database.
const tables = { events: new Map(), orders: new Map() };
const tick = () => new Promise((r) => setTimeout(r, 5));
const copy = (x) => (x ? structuredClone(x) : x);

export const db = {
  async get(table, id) { await tick(); return copy(tables[table].get(id)); },
  async put(table, row) { await tick(); tables[table].set(row.id, copy(row)); },
  async update(table, id, patch) { await tick(); tables[table].set(id, { ...tables[table].get(id), ...copy(patch) }); },
  async all(table) { await tick(); return [...tables[table].values()].map(copy); },
  table(name) { return (tables[name] ??= new Map()); },
  clear() { for (const t of Object.values(tables)) t.clear(); },
};
