"use client";

import { ALL_ANTENNAS, listFilterOn, type GwListFilter } from "@/lib/gw-list";
import type { GwRow } from "@/lib/services/gateways";

const nf = new Intl.NumberFormat("ro-RO");

/** Cele două alegeri comune (harta de contoare și «Antene: date și hartă»): a trimis ceva la noi / are locație. */
export function GwHeardPosFields({ f, set }: { f: GwListFilter; set: (p: Partial<GwListFilter>) => void }) {
  return (
    <>
      <label className="field"><span>Mesaje la noi</span>
        <select className="select" value={f.heard} onChange={(e) => set({ heard: e.target.value as GwListFilter["heard"] })}>
          <option value="all">Toate</option><option value="yes">Cu mesaje la noi</option><option value="no">Fără mesaje la noi</option>
        </select>
      </label>
      <label className="field"><span>Locație</span>
        <select className="select" value={f.pos} onChange={(e) => set({ pos: e.target.value as GwListFilter["pos"] })}>
          <option value="all">Toate</option><option value="yes">Pe hartă</option><option value="no">Fără locație</option>
        </select>
      </label>
    </>
  );
}

/** Filtrul antenelor din cardul de pe hartă + lista lor (și cele fără locație, care nu au marcaj pe hartă). */
export default function GwAntennaFilter({ f, set, rows, total, selected, onPick }: {
  f: GwListFilter; set: (p: Partial<GwListFilter>) => void;
  /** antenele care trec de toate filtrele */ rows: GwRow[]; total: number; selected: string | null; onPick: (g: GwRow) => void;
}) {
  const sorted = [...rows].sort((a, b) => a.name.localeCompare(b.name, "ro", { numeric: true }));
  return (
    <div className="gwf" role="group" aria-label="Filtru antene: nume, stare, mesaje, locație">
      <label className="field"><span>Caută antenă</span>
        <input className="input" type="search" value={f.q} onChange={(e) => set({ q: e.target.value })} placeholder="nume sau EUI…" />
      </label>
      <label className="field"><span>Stare</span>
        <select className="select" value={f.state} onChange={(e) => set({ state: e.target.value as GwListFilter["state"] })}>
          <option value="all">Toate</option><option value="on">Active</option><option value="slow">Lente</option><option value="off">Offline</option>
        </select>
      </label>
      <GwHeardPosFields f={f} set={set} />
      {listFilterOn(f) && <button type="button" className="btn btn-sm gwf-reset" onClick={() => set(ALL_ANTENNAS)}>Arată toate antenele</button>}
      <details className="gwf-list">
        <summary>{`Lista antenelor (${nf.format(rows.length)} din ${nf.format(total)})`}</summary>
        {sorted.length === 0 ? (
          <div className="cell-sub">Nicio antenă pentru filtrele alese.</div>
        ) : (
          <ul className="gw-list">
            {sorted.map((g) => (
              <li key={g.id}>
                <span className={`gw-dot gw-${g.state}`} aria-hidden="true" /> <button type="button" className="link-btn" aria-current={g.id === selected ? "true" : undefined} onClick={() => onPick(g)}>{g.name}</button>
                <div className="cell-sub">{[g.silent ? "fără mesaje la noi" : `${nf.format(g.devices)} contoare`, g.la === null ? "fără locație" : ""].filter(Boolean).join(" · ")}</div>
              </li>
            ))}
          </ul>
        )}
      </details>
    </div>
  );
}
