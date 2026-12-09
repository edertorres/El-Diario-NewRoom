// La página vive en el servidor: guardado automático por nota, bloqueos, choques de versión, cola sin conexión, fotos y migración.
// Servidor falso en memoria con las mismas reglas que preview-service/pages_store.py. Ejecutar: npx tsx tests/pageSync.test.ts
import assert from 'node:assert/strict';
import {
    PageSync, ApiError, planMigration, batchFromStories, saveStatusText,
    type PagesApi, type PageRecord, type RemoteStory, type RemoteLock, type RemoteImage, type PageChanges,
} from '../services/pageSync.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const KEY = '2026-12-03|07';
const norm = (l: string) => l.trim().replace(/\s+/g, '').toUpperCase();

class FakeServer {
    stories = new Map<string, RemoteStory & { seq: number }>();
    locks = new Map<string, { email: string; name: string; exp: number }>();
    images = new Map<string, RemoteImage & { seq: number; data: Blob }>();
    seq = 0; clock = 0; sent: string | null = null; calls = { putStory: 0, poll: 0 };
    meta: any = {};
    live(label: string) { const l = this.locks.get(label); return l && l.exp > this.clock ? l : null; }
    page(): PageRecord {
        return {
            exists: true, key: KEY, stories: Object.fromEntries([...this.stories].map(([k, v]) => [k, { ...v }])), seq: this.seq,
            locks: [...this.locks].filter(([k]) => this.live(k)).map(([label, l]) => ({ label, email: l.email, name: l.name })),
            images: [...this.images.values()].map(({ data, ...i }) => i), template_source: this.meta.template_source ?? null,
        };
    }
}
type Net = { down: boolean };

const apiFor = (srv: FakeServer, email: string, name: string, net: Net = { down: false }): PagesApi => {
    const guard = () => { if (net.down) throw new ApiError('Sin conexión con el servidor', 0); };
    return {
        async getPage() { guard(); return srv.page(); },
        async putPage(_k, meta) { guard(); Object.assign(srv.meta, meta); return srv.page(); },
        async putStory(_k, label, body) {
            guard(); srv.calls.putStory++;
            label = norm(label);
            const lock = srv.live(label);
            if (lock && lock.email !== email) throw new ApiError('En uso', 423, { message: 'En uso', owner: { email: lock.email, name: lock.name } });
            const cur = srv.stories.get(label);
            if (body.base_version !== (cur?.version ?? 0)) throw new ApiError('conflicto', 409, { message: 'x', current: cur ?? null });
            const next = { label, text: body.text ?? cur?.text ?? '', fit: body.fit !== undefined ? body.fit : cur?.fit ?? null, version: (cur?.version ?? 0) + 1, seq: ++srv.seq, updated_by: email, updated_by_name: name };
            if (cur && cur.text === next.text && JSON.stringify(cur.fit) === JSON.stringify(next.fit)) { srv.seq--; return cur; }
            srv.stories.set(label, next);
            return next;
        },
        async lock(_k, label): Promise<RemoteLock> {
            guard(); label = norm(label);
            const l = srv.live(label);
            if (l && l.email !== email) throw new ApiError('En uso', 423, { message: 'En uso', owner: { email: l.email, name: l.name } });
            srv.locks.set(label, { email, name, exp: srv.clock + 90_000 });
            return { label, email, name };
        },
        async unlock(_k, label) { guard(); const l = srv.locks.get(norm(label)); if (l?.email === email) srv.locks.delete(norm(label)); },
        async changes(_k, since): Promise<PageChanges> {
            guard(); srv.calls.poll++;
            const p = srv.page();
            return { seq: srv.seq, stories: [...srv.stories.values()].filter(s => s.seq > since), locks: p.locks, images: p.images };
        },
        async uploadImage(_k, label, file) {
            guard(); label = norm(label);
            const buf = new Uint8Array(await file.arrayBuffer());
            const sha = [...buf].reduce((a, b) => (a * 31 + b) >>> 0, 7).toString(16) + ':' + buf.length;
            const rec = { label, filename: file.name, sha256: sha, mime: file.type, size: buf.length, seq: ++srv.seq, data: file as Blob };
            srv.images.set(label, rec);
            return { label, filename: file.name, sha256: sha, mime: file.type, size: buf.length };
        },
        async downloadImage(_k, label) { guard(); const i = srv.images.get(norm(label)); if (!i) throw new ApiError('no', 404); return i.data; },
        async deleteImage(_k, label) { guard(); srv.images.delete(norm(label)); srv.seq++; },
        async markSent() { guard(); srv.sent = 'sent'; return srv.page(); },
    };
};

class MemStore { m = new Map<string, string>(); getItem(k: string) { return this.m.get(k) ?? null; } setItem(k: string, v: string) { this.m.set(k, v); } removeItem(k: string) { this.m.delete(k); } }
const mk = (srv: FakeServer, email: string, name: string, extra: { net?: Net; storage?: MemStore } = {}) => {
    const storage = extra.storage ?? new MemStore();
    const sync = new PageSync({ key: KEY, api: apiFor(srv, email, name, extra.net), me: email, storage, saveDelayMs: 15, pollMs: 1e9, heartbeatMs: 1e9, releaseGraceMs: 5, isVisible: () => true }, srv.page());
    return { sync, storage };
};

// 1. Guardado automático por nota, con debounce y versión
{
    const srv = new FakeServer();
    const { sync } = mk(srv, 'ana@x.com', 'Ana');
    sync.setText('texto1', 'H');
    sync.setText('texto1', 'Ho');
    sync.setText('texto1', 'Hola');
    assert.equal(sync.getSnapshot().status, 'pending');
    await sleep(60);
    assert.equal(srv.calls.putStory, 1, 'el debounce junta las teclas en un solo guardado');
    assert.equal(srv.stories.get('TEXTO1')!.text, 'Hola');
    assert.equal(sync.getSnapshot().status, 'saved'); assert.equal(saveStatusText(sync.getSnapshot()), 'Guardado ✓');
    sync.setText('TEXTO1', 'Hola'); await sleep(40);
    assert.equal(srv.calls.putStory, 1, 'mismo texto: no hay guardado');
    sync.setText('TEXTO1', 'Hola mundo'); sync.setText('TEXTO2', 'otra'); await sleep(60);
    assert.equal(srv.stories.get('TEXTO1')!.version, 2);
    assert.equal(srv.stories.get('TEXTO2')!.text, 'otra');
    // escribir lo mismo que hay en el servidor tras un cambio no guarda
    sync.setText('TEXTO2', 'otra!'); sync.setText('TEXTO2', 'otra'); await sleep(40);
    assert.equal(srv.stories.get('TEXTO2')!.version, 1, 'revertir antes de guardar = nada que guardar');
    sync.dispose();
}

// 2. El sondeo trae lo ajeno sin pisar lo propio ni lo bloqueado
{
    const srv = new FakeServer();
    const A = mk(srv, 'ana@x.com', 'Ana'), B = mk(srv, 'beto@x.com', 'Beto');
    const got: Array<{ label: string; text: string }> = [];
    B.sync.onRemote(items => got.push(...items));
    A.sync.setText('TEXTO1', 'de Ana'); A.sync.setText('TEXTO2', 'otra de Ana'); await sleep(50);
    B.sync.setText('TEXTO2', 'borrador de Beto'); // pendiente: no se pisa
    assert.equal(await B.sync.poll(), 1);
    assert.deepEqual(got, [{ label: 'TEXTO1', text: 'de Ana', fit: null }], 'solo la nota ajena sin cambios propios');
    assert.equal(B.sync.known('texto1')!.version, 1);
    // las notas propias no se reenvían como "remotas"
    assert.equal(await A.sync.poll(), 0);
    // B tiene TEXTO3 como nota activa: lo que llegue de TEXTO3 no se aplica encima
    B.sync.setActive('TEXTO3'); await sleep(10);
    srv.locks.delete('TEXTO3');
    srv.stories.set('TEXTO3', { label: 'TEXTO3', text: 'ajeno', fit: null, version: 1, seq: ++srv.seq });
    got.length = 0;
    assert.equal(await B.sync.poll(), 0, 'la nota que tengo abierta no se pisa');
    B.sync.dispose(); A.sync.dispose();
}

// 3. Bloqueo por nota: "En uso por", 423 y reintento al liberarse
{
    const srv = new FakeServer();
    const A = mk(srv, 'ana@x.com', 'Ana'), B = mk(srv, 'beto@x.com', 'Beto');
    A.sync.setActive('TEXTO1'); await sleep(15);
    assert.ok(srv.live('TEXTO1'));
    await B.sync.poll();
    assert.equal(B.sync.getLocks().TEXTO1.name, 'Ana', 'B ve "En uso por Ana"');
    assert.equal(A.sync.getLocks().TEXTO1, undefined, 'los bloqueos propios no cuentan');
    let lockEvents = 0; B.sync.subscribeLocks(() => lockEvents++);
    // B intenta enfocar la misma nota: 423 y queda de solo lectura
    B.sync.setActive('TEXTO1'); await sleep(15);
    assert.equal(B.sync.getLocks().TEXTO1.email, 'ana@x.com');
    // B escribe en TEXTO2 a la vez sin problema
    B.sync.setActive('TEXTO2'); B.sync.setText('TEXTO2', 'de Beto'); await sleep(60);
    assert.equal(srv.stories.get('TEXTO2')!.text, 'de Beto');
    // un cambio de B sobre la nota de Ana (p. ej. desde Monaco) queda a la espera
    B.sync.setText('TEXTO1', 'intruso'); await sleep(60);
    assert.equal(srv.stories.has('TEXTO1'), false);
    assert.equal(B.sync.getSnapshot().pending, 1);
    // Ana suelta (cambia de nota) y B lo logra en el siguiente sondeo
    A.sync.setActive('TEXTO9'); await sleep(40);
    assert.equal(srv.live('TEXTO1'), null, 'al salir de la nota se suelta');
    await B.sync.poll(); await sleep(60);
    assert.equal(srv.stories.get('TEXTO1')!.text, 'intruso');
    assert.equal(B.sync.getSnapshot().status, 'saved');
    assert.ok(lockEvents >= 1);
    // bloqueo vencido: otra persona puede tomar la nota
    srv.clock += 91_000;
    await B.sync.poll();
    assert.equal(srv.live('TEXTO9'), null);
    A.sync.dispose(); B.sync.dispose();
}

// 4. Choque de versión (409): se conserva lo propio, se ofrece elegir
{
    const srv = new FakeServer();
    const A = mk(srv, 'ana@x.com', 'Ana'), B = mk(srv, 'beto@x.com', 'Beto');
    A.sync.setText('TEXTO1', 'v1'); await sleep(50);
    await B.sync.poll();
    // el servidor cambia sin que B lo sepa (su sondeo aún no pasó)
    srv.stories.set('TEXTO1', { ...srv.stories.get('TEXTO1')!, text: 'v2 de Ana', version: 2, seq: ++srv.seq });
    B.sync.setText('TEXTO1', 'v1 editada por Beto'); await sleep(60);
    const snap = B.sync.getSnapshot();
    assert.equal(snap.status, 'conflict'); assert.deepEqual(snap.conflicts, ['TEXTO1']);
    assert.equal(B.sync.getConflicts()[0].theirs.text, 'v2 de Ana'); assert.equal(B.sync.getConflicts()[0].mine.text, 'v1 editada por Beto');
    assert.match(saveStatusText(snap), /Conflicto/);
    // mientras hay choque, lo que escribe B no se manda
    B.sync.setText('TEXTO1', 'v1 editada por Beto y más'); await sleep(40);
    assert.equal(srv.stories.get('TEXTO1')!.text, 'v2 de Ana');
    // "Quedarme con el mío"
    B.sync.resolveConflict('TEXTO1', 'mine'); await sleep(60);
    assert.equal(srv.stories.get('TEXTO1')!.text, 'v1 editada por Beto y más'); assert.equal(srv.stories.get('TEXTO1')!.version, 3);
    assert.equal(B.sync.getSnapshot().status, 'saved');
    // "Usar el suyo"
    srv.stories.set('TEXTO1', { ...srv.stories.get('TEXTO1')!, text: 'v4 de Ana', version: 4, seq: ++srv.seq });
    B.sync.setText('TEXTO1', 'otra de Beto'); await sleep(60);
    assert.equal(B.sync.getSnapshot().status, 'conflict');
    const got: string[] = []; B.sync.onRemote(i => got.push(...i.map(x => x.text)));
    B.sync.resolveConflict('TEXTO1', 'theirs');
    assert.deepEqual(got, ['v4 de Ana']); assert.equal(B.sync.getSnapshot().status, 'saved'); assert.equal(B.sync.known('TEXTO1')!.version, 4);
    // alguien guardó exactamente lo mismo: no hay conflicto
    srv.stories.set('TEXTO5', { label: 'TEXTO5', text: 'igual', fit: null, version: 1, seq: ++srv.seq });
    B.sync.setText('TEXTO5', 'igual'); await sleep(40);
    assert.equal(B.sync.getSnapshot().status, 'saved');
    A.sync.dispose(); B.sync.dispose();
}

// 5. Sin conexión: indicador, cola en localStorage, reintento al volver y recuperación tras recargar
{
    const srv = new FakeServer(); const net = { down: false };
    const { sync, storage } = mk(srv, 'ana@x.com', 'Ana', { net });
    sync.setText('TEXTO1', 'uno'); await sleep(50);
    net.down = true;
    sync.setText('TEXTO1', 'uno y dos'); sync.setText('TEXTO2', 'nueva'); await sleep(60);
    assert.equal(sync.getSnapshot().status, 'offline'); assert.equal(saveStatusText(sync.getSnapshot()), 'Sin conexión: se guardará al volver');
    assert.equal(srv.stories.get('TEXTO1')!.text, 'uno');
    const queue = JSON.parse(storage.getItem('idml_pagesync_queue:' + KEY)!);
    assert.deepEqual(queue, { TEXTO1: { text: 'uno y dos' }, TEXTO2: { text: 'nueva' } }, 'lo pendiente queda en localStorage');
    await sync.poll(); assert.equal(sync.getSnapshot().status, 'offline', 'el sondeo sin red sigue sin conexión');
    // la página se recarga sin red: la cola se recupera en una instancia nueva
    sync.dispose();
    const again = mk(srv, 'ana@x.com', 'Ana', { net, storage });
    const rec = again.sync.adoptQueue();
    assert.deepEqual(rec, { TEXTO1: 'uno y dos', TEXTO2: 'nueva' });
    // vuelve la red: el siguiente sondeo reintenta y guarda
    net.down = false;
    await again.sync.poll(); await sleep(80);
    assert.equal(srv.stories.get('TEXTO1')!.text, 'uno y dos'); assert.equal(srv.stories.get('TEXTO2')!.text, 'nueva');
    assert.equal(again.sync.getSnapshot().status, 'saved');
    assert.equal(storage.getItem('idml_pagesync_queue:' + KEY), null, 'la cola se vacía al guardar');
    again.sync.dispose();
}

// 6. Ajustes ("Ajustar") viajan con la nota y solo se guardan los que cambian
{
    const srv = new FakeServer();
    const { sync } = mk(srv, 'ana@x.com', 'Ana');
    sync.setText('TEXTO1', 'texto'); await sleep(50);
    const fit = { hash: 'h1', tracking: { 0: -5 } };
    sync.syncFits({ TEXTO1: fit }); await sleep(50);
    assert.deepEqual(srv.stories.get('TEXTO1')!.fit, fit);
    const v = srv.stories.get('TEXTO1')!.version;
    sync.syncFits({ TEXTO1: { ...fit } }); await sleep(40);
    assert.equal(srv.stories.get('TEXTO1')!.version, v, 'mismo ajuste: sin guardado');
    sync.syncFits({}); await sleep(50);
    assert.equal(srv.stories.get('TEXTO1')!.fit, null, 'quitar el ajuste lo borra');
    assert.equal(srv.stories.get('TEXTO1')!.text, 'texto');
    sync.dispose();
}

// 7. Fotos: se suben, se quitan y llegan las de otra persona
{
    const srv = new FakeServer();
    const A = mk(srv, 'ana@x.com', 'Ana'), B = mk(srv, 'beto@x.com', 'Beto');
    const f1 = new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });
    await A.sync.syncImages(new Map([['foto1', f1]]));
    assert.equal(srv.images.get('FOTO1')!.filename, 'a.png');
    await A.sync.syncImages(new Map([['FOTO1', f1]]));
    assert.equal(srv.seq, 1, 'la misma foto no se vuelve a subir');
    const ev: any[] = []; B.sync.onImages(c => ev.push(c));
    await B.sync.poll();
    assert.deepEqual(ev.map(e => e.changed.map((i: RemoteImage) => i.label)), [['FOTO1']]);
    await B.sync.poll(); assert.equal(ev.length, 1, 'la misma foto no se anuncia dos veces');
    // A quita la foto; B se entera
    await A.sync.syncImages(new Map());
    assert.equal(srv.images.size, 0);
    await B.sync.poll();
    assert.deepEqual(ev[1], { changed: [], removed: ['FOTO1'] });
    // una foto que B ya tenía (descargada al abrir) no se sube ni se borra
    const f2 = new File([new Uint8Array([9, 9])], 'b.png', { type: 'image/png' });
    await A.sync.syncImages(new Map([['FOTO2', f2]]));
    const dl = await apiFor(srv, 'beto@x.com', 'Beto').downloadImage(KEY, 'FOTO2');
    const f2b = new File([dl], 'b.png', { type: 'image/png' });
    B.sync.adoptImage('FOTO2', f2b, srv.images.get('FOTO2')!.sha256);
    const before = srv.seq;
    await B.sync.syncImages(new Map([['FOTO2', f2b]]));
    assert.equal(srv.seq, before); assert.equal(srv.images.size, 1);
    A.sync.dispose(); B.sync.dispose();
}

// 8. dispose: guarda lo pendiente y suelta los bloqueos; markSent guarda antes de marcar
{
    const srv = new FakeServer();
    const { sync } = mk(srv, 'ana@x.com', 'Ana');
    sync.setActive('TEXTO1'); await sleep(15);
    sync.setText('TEXTO1', 'último texto');
    sync.dispose();
    await sleep(60);
    assert.equal(srv.stories.get('TEXTO1')!.text, 'último texto', 'al cerrar se guarda lo pendiente');
    assert.equal(srv.live('TEXTO1'), null, 'y se suelta la nota');
    const b = mk(srv, 'beto@x.com', 'Beto');
    b.sync.setText('TEXTO2', 'antes de enviar');
    await b.sync.markSent();
    assert.equal(srv.stories.get('TEXTO2')!.text, 'antes de enviar'); assert.equal(srv.sent, 'sent');
    b.sync.dispose();
}

// 8b. El servidor dice quién eres: así un bloqueo propio nunca se toma por ajeno
{
    const srv = new FakeServer();
    srv.locks.set('TEXTO1', { email: 'ana@x.com', name: 'Ana', exp: 1e12 });
    const page = { ...srv.page(), me: 'ana@x.com' };
    const sync = new PageSync({ key: KEY, api: apiFor(srv, 'ana@x.com', 'Ana'), me: 'redactor@otro.com', storage: new MemStore(), pollMs: 1e9, heartbeatMs: 1e9 }, page);
    assert.deepEqual(sync.getLocks(), {}, 'mi bloqueo no es "En uso por otro" aunque la sesión local diga otro correo');
    sync.dispose();
}

// 8c. Pestaña olvidada: sin actividad el bloqueo deja de renovarse y se suelta; al volver a escribir se retoma
{
    const srv = new FakeServer();
    const sync = new PageSync({ key: KEY, api: apiFor(srv, 'ana@x.com', 'Ana'), me: 'ana@x.com', storage: new MemStore(), saveDelayMs: 10, pollMs: 1e9, heartbeatMs: 20, idleMs: 50, releaseGraceMs: 5 }, srv.page());
    sync.start();
    sync.setActive('TEXTO1'); await sleep(10);
    assert.ok(srv.live('TEXTO1'));
    await sleep(150);
    assert.equal(srv.live('TEXTO1'), null, 'sin actividad se suelta');
    sync.setText('TEXTO1', 'vuelvo'); await sleep(40);
    assert.ok(srv.live('TEXTO1'), 'al escribir de nuevo se vuelve a tomar');
    assert.equal(srv.stories.get('TEXTO1')!.text, 'vuelvo');
    sync.dispose();
}

// 9. Migración desde localStorage y texto por lote del servidor
{
    const batch = '##TEXTO1\nHola\n\n##TEXTO2\n\n##TITULO\nUn título';
    const mig = planMigration({ stories: {} }, batch, { texto1: { hash: 'x', tracking: {} } });
    assert.deepEqual(mig, { texts: { TEXTO1: 'Hola', TITULO: 'Un título' }, fits: { TEXTO1: { hash: 'x', tracking: {} } } });
    assert.equal(planMigration({ stories: { TEXTO1: { label: 'TEXTO1', text: 'ya', fit: null, version: 1 } } }, batch), null, 'si el servidor ya tiene la página no se migra');
    assert.equal(planMigration({ stories: {} }, '', {}), null, 'sin borrador local no hay nada que migrar');
    const text = batchFromStories({ TITULO: { text: 'T' }, TEXTO1: { text: 'a\n##b' }, VACIA: { text: '  ' } }, { texto2: 'x' });
    assert.equal(text, '##TEXTO1\na\n# #b\n\n##TEXTO2\nx\n\n##TITULO\nT');
}

console.log('pageSync.test.ts OK');
process.exit(0);
