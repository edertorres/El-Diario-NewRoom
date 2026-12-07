import React from 'react';
import { findTableBlocks, gridCells, replaceTableBlock, resolveMode, type TableBlock, type TableMode, type TableModel } from '../utils/tables';

interface Props {
    /** Texto del marco (con los bloques `[tabla]…[/tabla]`). */
    text: string;
    onChange: (text: string) => void;
}

const MODES: Array<{ value: TableMode; label: string }> = [
    { value: 'auto', label: 'Automático' },
    { value: 'real', label: 'Tabla real' },
    { value: 'tabs', label: 'Tabuladores' },
];

const alignClass = (a: string) => (a === 'r' ? 'text-right' : a === 'c' ? 'text-center' : 'text-left');

/**
 * Cuadrícula legible y editable de los bloques `[tabla]…[/tabla]` del texto: cada celda es un campo (al cambiarlo se reescribe el bloque
 * en el texto, que sigue siendo la fuente) y se elige el tipo (automático / tabla real / tabuladores) y si la primera fila es encabezado.
 * Lo de dentro de `**…**` sale en negrita en la página; aquí se edita tal cual. No inserta ni borra filas: eso se hace en el texto del bloque.
 */
export const TableGrid: React.FC<Props> = ({ text, onChange }) => {
    const blocks = findTableBlocks(text);
    if (!blocks.length) return null;

    const apply = (b: TableBlock, model: TableModel) => onChange(replaceTableBlock(text, b, model));
    const setCell = (b: TableBlock, r: number, c: number, v: string) => {
        const rows = b.model.rows.map(row => row.slice());
        rows[r][c] = v.replace(/[\r\n]+/g, ' ');
        apply(b, { ...b.model, rows });
    };

    return (
        <div className="space-y-3" data-testid="table-grids">
            {blocks.map((b, i) => {
                const m = b.model;
                const mode = resolveMode(m);
                const cells = gridCells(m);
                const nc = m.rows[0].length;
                return (
                    <section key={`${b.first}:${i}`} className="rounded-lg border border-cyan-300 bg-cyan-50/40 p-2" data-testid="table-grid" aria-label={`Tabla ${i + 1}`}>
                        <header className="flex flex-wrap items-center gap-2 mb-1.5">
                            <span className="text-xs font-black text-cyan-900">Tabla {i + 1}</span>
                            <span className="text-[11px] text-cyan-800">{m.rows.length} filas × {nc} columnas · {mode === 'real' ? 'tabla real' : 'texto con tabuladores'}{m.mode === 'auto' ? ' (automático)' : ''}</span>
                            <label className="ml-auto flex items-center gap-1 text-[11px] text-gray-700">Tipo
                                <select value={m.mode} aria-label={`Tipo de la tabla ${i + 1}`} data-testid="table-mode"
                                    onChange={e => apply(b, { ...m, mode: e.target.value as TableMode })}
                                    className="rounded border border-gray-300 bg-white px-1 py-0.5 text-[11px]">
                                    {MODES.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                                </select>
                            </label>
                            <label className="flex items-center gap-1 text-[11px] text-gray-700">
                                <input type="checkbox" checked={m.header > 0} data-testid="table-header"
                                    onChange={e => apply(b, { ...m, header: e.target.checked ? Math.max(1, m.header) : 0, hasSeparator: e.target.checked || m.align.includes('r') })} />
                                Encabezado
                            </label>
                        </header>
                        {m.caption && <p className="text-[11px] font-bold text-gray-700 mb-1">{m.caption}</p>}
                        <div className="overflow-x-auto">
                            <table className="w-full border-collapse text-[12px]">
                                <tbody>
                                    {m.rows.map((row, r) => (
                                        <tr key={r} className={r < m.header ? 'bg-gray-200/70 font-bold' : 'border-b border-gray-300/70'}>
                                            {cells.filter(x => x.r === r).map(x => (
                                                <td key={x.c} rowSpan={x.rs} colSpan={x.cs} className="p-0 align-top border border-gray-200/60">
                                                    <input value={x.text} aria-label={`Fila ${r + 1}, columna ${x.c + 1}`}
                                                        onChange={e => setCell(b, r, x.c, e.target.value)}
                                                        className={`w-full min-w-[3rem] bg-transparent px-1.5 py-0.5 outline-none focus:bg-white focus:ring-1 focus:ring-cyan-500 ${alignClass(x.cs > 1 && r < m.header ? 'c' : m.align[x.c])}`} />
                                                </td>
                                            ))}
                                            {void row}
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                        {m.notes.length > 0 && <p className="mt-1 text-[11px] italic text-gray-600">{m.notes.join(' · ')}</p>}
                    </section>
                );
            })}
        </div>
    );
};
