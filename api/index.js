const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json());

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// Imagem base padrão atraente (palco/show iluminado em alta resolução)
const DEFAULT_EVENT_IMG = 'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14?w=1000&auto=format&fit=crop&q=85';

// Validação de formato de e-mail
function isValidEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(clean);
}

// Helper para buscar o perfil real diretamente no banco Neon (sem case-sensitive)
async function getAuthenticatedUser(req) {
    const rawId = req.headers['x-user-id'] || req.query.user_id || req.body?.actor_id;
    const userId = String(rawId || '').trim();
    if (!userId) return null;

    const result = await pool.query(
        'SELECT id, name, email, role, initials FROM users WHERE TRIM(id) = $1',
        [userId]
    );
    return result.rows[0] || null;
}

// Middleware: bloqueia acesso se não for ADMIN no banco
async function requireAdmin(req, res, next) {
    try {
        const user = await getAuthenticatedUser(req);
        if (!user) return res.status(401).json({ error: 'Não autenticado.' });
        if (String(user.role || '').toUpperCase() !== 'ADMIN') {
            return res.status(403).json({ error: 'Acesso negado: restrito a administradores.' });
        }
        req.authUser = user;
        next();
    } catch (err) {
        res.status(500).json({ error: 'Erro ao validar permissão.' });
    }
}

// Middleware: bloqueia criação/edição/exclusão se não for EMPRESA ou ADMIN no banco
async function requireCompanyOrAdmin(req, res, next) {
    try {
        const user = await getAuthenticatedUser(req);
        if (!user) return res.status(401).json({ error: 'Não autenticado.' });
        const role = String(user.role || '').toUpperCase();
        if (role !== 'EMPRESA' && role !== 'ADMIN') {
            return res.status(403).json({ error: 'Acesso negado: apenas empresas ou administradores.' });
        }
        req.authUser = user;
        next();
    } catch (err) {
        res.status(500).json({ error: 'Erro ao validar permissão.' });
    }
}

// 1. Sincronizar estado inicial + Auto-Seed (filtra dados conforme o perfil real no banco)
app.get('/api/v1/state', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const userCheck = await pool.query('SELECT COUNT(*) FROM users');
        if (Number(userCheck.rows[0].count) === 0) {
            await pool.query(`
                INSERT INTO users (id, name, email, password, role, initials) VALUES 
                ('usr-1', 'Lucas Silva', 'lucas.silva@email.com', '123', 'PUBLICO', 'LS'),
                ('usr-2', 'Live Marketing Produções', 'contato@livemarketing.com.br', '123', 'EMPRESA', 'LM'),
                ('usr-3', 'Suporte All Tickets', 'admin@alltickets.com.br', '123', 'ADMIN', 'AT')
                ON CONFLICT (id) DO NOTHING;
            `);
        }

        const eventCheck = await pool.query('SELECT COUNT(*) FROM events');
        if (Number(eventCheck.rows[0].count) === 0) {
            await pool.query(`
                INSERT INTO events (id, company_id, title, category, price, stock, likes_count, img) VALUES 
                ('evt-demo-1', 'usr-2', 'Festival All Tickets Apresentação 2026', 'Shows e Festivais', 50.00, 100, 15, '${DEFAULT_EVENT_IMG}')
                ON CONFLICT (id) DO NOTHING;
            `);
        }

        const authUser = await getAuthenticatedUser(req);
        const role = authUser ? String(authUser.role || '').toUpperCase() : '';

        const eventsRes = await pool.query('SELECT * FROM events ORDER BY title ASC');
        const events = eventsRes.rows.map(e => ({ ...e, price: Number(e.price) }));

        // Se for ADMIN real no banco, libera a visão completa
        if (authUser && role === 'ADMIN') {
            const [users, tickets, transactions, requests] = await Promise.all([
                pool.query('SELECT id, name, email, role, initials FROM users ORDER BY name ASC'),
                pool.query('SELECT * FROM tickets ORDER BY created_at DESC'),
                pool.query('SELECT * FROM financial_transactions'),
                pool.query('SELECT * FROM company_requests ORDER BY id DESC')
            ]);

            return res.json({
                users: users.rows,
                events,
                tickets: tickets.rows.map(t => ({ ...t, price: Number(t.price) })),
                transactions: transactions.rows.map(tr => ({
                    ...tr,
                    total_amount: Number(tr.total_amount),
                    company_share_80: Number(tr.company_share_80),
                    platform_share_20: Number(tr.platform_share_20)
                })),
                companyRequests: requests.rows
            });
        }

        // Se for EMPRESA real no banco, libera apenas os dados da própria empresa
        if (authUser && role === 'EMPRESA') {
            const [tickets, transactions] = await Promise.all([
                pool.query(
                    `SELECT t.* FROM tickets t 
                     LEFT JOIN events e ON t.event_id = e.id 
                     WHERE t.user_id = $1 OR e.company_id = $1 
                     ORDER BY t.created_at DESC`,
                    [authUser.id]
                ),
                pool.query('SELECT * FROM financial_transactions WHERE company_id = $1', [authUser.id])
            ]);

            return res.json({
                users: [authUser],
                events,
                tickets: tickets.rows.map(t => ({ ...t, price: Number(t.price) })),
                transactions: transactions.rows.map(tr => ({
                    ...tr,
                    total_amount: Number(tr.total_amount),
                    company_share_80: Number(tr.company_share_80),
                    platform_share_20: Number(tr.platform_share_20)
                })),
                companyRequests: []
            });
        }

        // Se for usuário PUBLICO ou visitante, retorna seus ingressos e suas próprias solicitações
        let myTickets = [];
        let myRequests = [];
        if (authUser) {
            const [tRes, rRes] = await Promise.all([
                pool.query('SELECT * FROM tickets WHERE user_id = $1 ORDER BY created_at DESC', [authUser.id]),
                pool.query('SELECT * FROM company_requests WHERE user_id = $1 OR LOWER(email) = LOWER($2)', [authUser.id, authUser.email])
            ]);
            myTickets = tRes.rows;
            myRequests = rRes.rows;
        }

        res.json({
            users: authUser ? [authUser] : [],
            events,
            tickets: myTickets.map(t => ({ ...t, price: Number(t.price) })),
            transactions: [],
            companyRequests: myRequests
        });
    } catch (err) {
        console.error('Erro no /api/v1/state:', err);
        res.status(500).json({ error: err.message });
    }
});

// 2. Login
app.post('/api/v1/login', async (req, res) => {
    try {
        const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
        const password = String(req.body?.password || '');

        const result = await pool.query(
            'SELECT id, name, email, role, initials FROM users WHERE LOWER(email) = $1 AND password = $2',
            [cleanEmail, password]
        );
        if (result.rows.length === 0) return res.status(401).json({ error: 'Credenciais inválidas' });
        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: 'Erro interno no login.' });
    }
});

// 3. Cadastro (com validação de domínio no servidor)
app.post('/api/v1/register', async (req, res) => {
    const cleanName = String(req.body?.name || '').trim();
    const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    if (!cleanName || !cleanEmail || !password) {
        return res.status(400).json({ error: 'Preencha todos os campos.' });
    }

    if (!isValidEmail(cleanEmail)) {
        return res.status(400).json({
            error: 'E-mail inválido. Informe um endereço completo com @ e domínio.'
        });
    }

    const id = `usr-${Date.now()}`;
    const initials = cleanName.split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase() || 'U';

    try {
        const result = await pool.query(
            'INSERT INTO users (id, name, email, password, role, initials) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, email, role, initials',
            [id, cleanName, cleanEmail, password, 'PUBLICO', initials]
        );
        res.status(201).json(result.rows[0]);
    } catch (err) {
        if (err.code === '23505') {
            return res.status(400).json({ error: 'E-mail já cadastrado.' });
        }
        res.status(500).json({ error: 'Erro interno ao cadastrar usuário.' });
    }
});

// 3.1 Atualizar Perfil do Usuário Autenticado
app.put('/api/v1/users/me', async (req, res) => {
    try {
        const authUser = await getAuthenticatedUser(req);
        if (!authUser) return res.status(401).json({ error: 'Não autenticado.' });

        const cleanName = String(req.body?.name || '').trim();
        const cleanEmail = String(req.body?.email || '').trim().toLowerCase();

        if (!cleanName || !cleanEmail) {
            return res.status(400).json({ error: 'Nome e e-mail são obrigatórios.' });
        }

        if (!isValidEmail(cleanEmail)) {
            return res.status(400).json({ error: 'Formato de e-mail inválido.' });
        }

        const initials = cleanName.split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase() || 'U';

        const result = await pool.query(
            'UPDATE users SET name = $1, email = $2, initials = $3 WHERE id = $4 RETURNING id, name, email, role, initials',
            [cleanName, cleanEmail, initials, authUser.id]
        );

        res.json(result.rows[0]);
    } catch (err) {
        if (err.code === '23505') {
            return res.status(400).json({ error: 'Este e-mail já está em uso por outra conta.' });
        }
        console.error('Erro ao atualizar perfil:', err);
        res.status(500).json({ error: 'Erro ao atualizar dados cadastrais.' });
    }
});

// 4. Checkout com Split Financeiro 80/20
app.post('/api/v1/events/:id/purchase', async (req, res) => {
    const authUser = await getAuthenticatedUser(req);
    const userId = authUser ? authUser.id : String(req.body?.user_id || '').trim();
    const eventId = req.params.id;
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const userRes = await client.query('SELECT id FROM users WHERE TRIM(id) = $1', [userId]);
        if (userRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(401).json({ error: 'Usuário inválido para compra.' });
        }

        const evtRes = await client.query('SELECT * FROM events WHERE id = $1 FOR UPDATE', [eventId]);
        const evt = evtRes.rows[0];

        if (!evt || evt.stock <= 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Ingressos esgotados.' });
        }

        await client.query('UPDATE events SET stock = stock - 1 WHERE id = $1', [eventId]);

        const ticketId = `tkt-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
        const qrHash = 'QR-' + crypto.randomBytes(4).toString('hex').toUpperCase();
        const total = Number(evt.price);

        const tktRes = await client.query(
            'INSERT INTO tickets (id, user_id, event_id, event_title, price, qr_hash) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
            [ticketId, userRes.rows[0].id, eventId, evt.title, total, qrHash]
        );

        await client.query(
            'INSERT INTO financial_transactions (id, ticket_id, company_id, total_amount, company_share_80, platform_share_20) VALUES ($1, $2, $3, $4, $5, $6)',
            [`fin-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`, ticketId, evt.company_id, total, total * 0.80, total * 0.20]
        );

        await client.query('COMMIT');
        res.status(201).json(tktRes.rows[0]);
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// 5. Validador de Portaria Antifraude (protegido para a empresa dona do evento ou ADMIN)
app.post('/api/v1/tickets/validate', requireCompanyOrAdmin, async (req, res) => {
    const qrHash = String(req.body?.qr_hash || '').trim().toUpperCase();

    try {
        const result = await pool.query(
            `SELECT t.*, e.company_id 
             FROM tickets t 
             LEFT JOIN events e ON t.event_id = e.id 
             WHERE t.qr_hash = $1`,
            [qrHash]
        );
        const ticket = result.rows[0];

        if (!ticket) {
            return res.status(404).json({ status: 'NOT_FOUND', error: 'Código inexistente no sistema.' });
        }

        if (String(req.authUser.role || '').toUpperCase() !== 'ADMIN' && ticket.company_id !== req.authUser.id) {
            return res.status(403).json({
                status: 'FORBIDDEN',
                error: 'Este ingresso pertence a um evento de outra empresa produtora.'
            });
        }

        if (ticket.is_used) {
            return res.status(400).json({
                status: 'USED',
                error: 'ALERTA: Ingresso já utilizado anteriormente na portaria.'
            });
        }

        await pool.query('UPDATE tickets SET is_used = TRUE WHERE id = $1', [ticket.id]);
        res.json({
            status: 'VALIDATED',
            message: `Bilhete "${ticket.event_title}" validado e queimado com sucesso!`
        });
    } catch (err) {
        console.error('Erro ao validar ingresso:', err);
        res.status(500).json({ error: 'Erro interno ao validar ingresso.' });
    }
});

// 6. Curtir Evento (Persistência no Neon)
app.post('/api/v1/events/:id/like', async (req, res) => {
    const { id } = req.params;
    const delta = req.body?.liked === false ? -1 : 1;
    try {
        const result = await pool.query(
            'UPDATE events SET likes_count = GREATEST(0, COALESCE(likes_count, 0) + $1) WHERE id = $2 RETURNING likes_count',
            [delta, id]
        );
        if (result.rowCount === 0) return res.status(404).json({ error: 'Evento não encontrado.' });
        res.json({ likes_count: result.rows[0].likes_count });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao registrar curtida.' });
    }
});

// 7. Criar Evento (protegido para EMPRESA ou ADMIN + imagem padrão automática)
app.post('/api/v1/events', requireCompanyOrAdmin, async (req, res) => {
    const { company_id, title, category, price, stock, img } = req.body;
    const ownerId = String(req.authUser.role || '').toUpperCase() === 'ADMIN'
        ? (company_id || req.authUser.id)
        : req.authUser.id;
    const cleanImg = String(img || '').trim() || DEFAULT_EVENT_IMG;
    const id = `evt-${Date.now()}`;

    try {
        const result = await pool.query(
            'INSERT INTO events (id, company_id, title, category, price, stock, img) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
            [id, ownerId, title, category, price, stock, cleanImg]
        );
        res.status(201).json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao criar evento.' });
    }
});

// 8. Editar Evento (protegido: apenas a empresa dona ou ADMIN)
app.put('/api/v1/events/:id', requireCompanyOrAdmin, async (req, res) => {
    const { id } = req.params;
    const { title, category, price, stock, img } = req.body;

    if (!title || isNaN(price) || isNaN(stock)) {
        return res.status(400).json({ error: 'Dados inválidos para atualizar o evento.' });
    }

    const cleanImg = String(img || '').trim() || DEFAULT_EVENT_IMG;

    try {
        const existing = await pool.query('SELECT company_id FROM events WHERE id = $1', [id]);
        if (existing.rowCount === 0) return res.status(404).json({ error: 'Evento não encontrado no banco.' });

        if (String(req.authUser.role || '').toUpperCase() !== 'ADMIN' && existing.rows[0].company_id !== req.authUser.id) {
            return res.status(403).json({ error: 'Você só pode editar eventos da sua própria empresa.' });
        }

        const result = await pool.query(
            `UPDATE events 
             SET title = $1,
                 category = $2,
                 price = $3,
                 stock = $4,
                 img = $5
             WHERE id = $6
             RETURNING *`,
            [title, category, price, stock, cleanImg, id]
        );

        res.json(result.rows[0]);
    } catch (err) {
        console.error('Erro ao atualizar evento:', err);
        res.status(500).json({ error: 'Erro interno ao salvar alterações do evento.' });
    }
});

// 9. Excluir Evento (remove ingressos/transações vinculadas sem erro de FK)
app.delete('/api/v1/events/:id', requireCompanyOrAdmin, async (req, res) => {
    const { id } = req.params;
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const existing = await client.query('SELECT company_id FROM events WHERE id = $1', [id]);
        if (existing.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Evento não encontrado.' });
        }

        if (String(req.authUser.role || '').toUpperCase() !== 'ADMIN' && existing.rows[0].company_id !== req.authUser.id) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Sem permissão para excluir este evento.' });
        }

        await client.query(
            'DELETE FROM financial_transactions WHERE ticket_id IN (SELECT id FROM tickets WHERE event_id = $1)',
            [id]
        );
        await client.query('DELETE FROM tickets WHERE event_id = $1', [id]);
        await client.query('DELETE FROM events WHERE id = $1', [id]);

        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Erro ao excluir evento:', err);
        res.status(500).json({ error: 'Erro ao excluir evento.' });
    } finally {
        client.release();
    }
});

// 10. Solicitações de Vinculação Empresarial (Submeter proposta)
app.post('/api/v1/company-requests', async (req, res) => {
    try {
        const authUser = await getAuthenticatedUser(req);
        if (!authUser) {
            return res.status(401).json({ error: 'Faça login antes de solicitar vinculação empresarial.' });
        }

        const companyName = String(req.body?.company_name || '').trim();
        const cnpj = String(req.body?.cnpj || '').trim();
        const email = String(req.body?.email || '').trim().toLowerCase();
        const description = String(req.body?.description || '').trim();

        if (!companyName || !cnpj || !email || !description) {
            return res.status(400).json({ error: 'Preencha todos os campos da solicitação.' });
        }

        if (!isValidEmail(email)) {
            return res.status(400).json({ error: 'E-mail comercial inválido.' });
        }

        const id = `REQ-${Date.now()}`;
        const result = await pool.query(
            `INSERT INTO company_requests (id, user_id, company_name, cnpj, email, description, status)
             VALUES ($1, $2, $3, $4, $5, $6, 'PENDENTE') RETURNING *`,
            [id, authUser.id, companyName, cnpj, email, description]
        );

        res.status(201).json(result.rows[0]);
    } catch (err) {
        console.error('Erro ao criar solicitação empresarial:', err);
        res.status(500).json({ error: 'Erro interno ao registrar solicitação.' });
    }
});

// 11. Auditoria ADM: Aprovar ou Rejeitar Solicitação Empresarial
app.patch('/api/v1/admin/company-requests/:id', requireAdmin, async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;

    if (!['APROVADO', 'REJEITADO'].includes(status)) {
        return res.status(400).json({ error: 'Status inválido.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const reqRes = await client.query('SELECT * FROM company_requests WHERE id = $1 FOR UPDATE', [id]);
        if (reqRes.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Solicitação não encontrada.' });
        }

        const requestRow = reqRes.rows[0];
        await client.query('UPDATE company_requests SET status = $1 WHERE id = $2', [status, id]);

        if (status === 'APROVADO' && requestRow.user_id) {
            await client.query("UPDATE users SET role = 'EMPRESA' WHERE id = $1", [requestRow.user_id]);
        }

        await client.query('COMMIT');
        res.json({ success: true, status });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Erro ao auditar solicitação:', err);
        res.status(500).json({ error: 'Erro interno ao processar solicitação.' });
    } finally {
        client.release();
    }
});

// 12. Rota Exclusiva do Painel ADM: Alterar papel (role) de usuário
app.patch('/api/v1/admin/users/:id/role', requireAdmin, async (req, res) => {
    const targetId = req.params.id;
    const { role } = req.body;

    if (!['PUBLICO', 'EMPRESA', 'ADMIN'].includes(role)) {
        return res.status(400).json({ error: 'Papel inválido.' });
    }

    try {
        const result = await pool.query(
            'UPDATE users SET role = $1 WHERE id = $2 RETURNING id, name, email, role, initials',
            [role, targetId]
        );
        if (result.rowCount === 0) return res.status(404).json({ error: 'Usuário não encontrado.' });
        res.json(result.rows[0]);
    } catch (err) {
        console.error('Erro ao alterar papel do usuário:', err);
        res.status(500).json({ error: 'Erro ao atualizar papel do usuário.' });
    }
});

// 13. Rota Exclusiva do Painel ADM: Excluir usuário
app.delete('/api/v1/admin/users/:id', requireAdmin, async (req, res) => {
    const targetId = req.params.id;
    if (targetId === req.authUser.id) {
        return res.status(400).json({ error: 'Você não pode excluir sua própria conta de administrador.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        await client.query(
            `DELETE FROM financial_transactions 
             WHERE company_id = $1 
                OR ticket_id IN (
                    SELECT t.id FROM tickets t 
                    JOIN events e ON t.event_id = e.id 
                    WHERE e.company_id = $1
                )`,
            [targetId]
        );
        await client.query(
            'DELETE FROM tickets WHERE user_id = $1 OR event_id IN (SELECT id FROM events WHERE company_id = $1)',
            [targetId]
        );
        await client.query('DELETE FROM events WHERE company_id = $1', [targetId]);
        await client.query('DELETE FROM company_requests WHERE user_id = $1', [targetId]);
        await client.query('DELETE FROM users WHERE id = $1', [targetId]);

        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Erro ao remover usuário:', err);
        res.status(500).json({ error: 'Erro ao remover usuário.' });
    } finally {
        client.release();
    }
});

module.exports = app;
