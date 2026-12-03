// API du tableau de bord pour les prospects. Même accès que le reste de VuePro (machine locale ou mot de passe).
// La clé Google n'est jamais renvoyée : seule l'adresse du compte de service est visible.
function registerProspectRoutes(app, prospects, logger = console) {
    const run = (handler) => async (req, res) => {
        try {
            const result = await handler(req);
            if (result && result.error && !result.results) return res.status(400).json({ error: result.error });
            res.json(result ?? { success: true });
        } catch (e) {
            if (!e.message) logger.error('[PROSPECTS] Erreur API');
            res.status(400).json({ error: e.message || 'Erreur' });
        }
    };

    app.get('/api/prospects/overview', run(() => prospects.overview()));
    app.get('/api/prospects', run(() => ({ items: prospects.list() })));
    app.get('/api/prospects/item/:id', run((req) => prospects.item(req.params.id) || { error: 'Prospect introuvable.' }));
    app.post('/api/prospects/item/:id/status', run((req) => prospects.setStatus(req.params.id, req.body?.status, 'VuePro')));
    app.post('/api/prospects/item/:id/notes', run((req) => prospects.addNote(req.params.id, req.body?.text, 'VuePro')));
    app.post('/api/prospects/item/:id/notify', run((req) => prospects.resend(req.params.id)));

    app.post('/api/prospects/settings', run((req) => { prospects.setSettings(req.body || {}); }));
    app.post('/api/prospects/google/key', run((req) => prospects.setKey(req.body?.key)));
    app.delete('/api/prospects/google/key', run(() => { prospects.removeKey(); }));
    app.post('/api/prospects/google/inspect', run((req) => prospects.inspect(req.body || {})));
    app.post('/api/prospects/sources', run((req) => prospects.addSource(req.body || {})));
    app.put('/api/prospects/sources/:id', run(async (req) => ({ source: await prospects.updateSource(req.params.id, req.body || {}) })));
    app.delete('/api/prospects/sources/:id', run((req) => prospects.removeSource(req.params.id) ? { success: true } : { error: 'Feuille introuvable.' }));
    app.post('/api/prospects/sync', run(() => prospects.sync('vuepro')));
}

module.exports = { registerProspectRoutes };
