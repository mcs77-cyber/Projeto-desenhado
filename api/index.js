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

// 1. Sincronizar estado inicial + Auto-Seed (cria usuários e eventos se o banco estiver vazio)
app.get('/api/v1/state', async (req, res) => {
    try {
        // Verifica se os usuários padrão já existem no Neon; se não, cria automaticamente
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

        // Cria um evento inicial aberto com bastante estoque caso não exista nenhum
        const eventCheck = await pool.query('SELECT COUNT(*) FROM events');
        if (Number(eventCheck.rows[0].count) === 0) {
            await pool.query(`
                INSERT INTO events (id, company_id, title, category, price, stock, likes_count, img) VALUES 
                ('evt-demo-1', 'usr-2', 'Festival All Tickets Apresentação 2026', 'Shows e Festivais', 50.00, 100, 15, 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?w=600&auto=format&fit=crop&q=80')
                ON CONFLICT (id) DO NOTHING;
            `);
        }

        const [users, events, tickets, transactions, requests] = await Promise.all([
            pool.query('SELECT id, name, email, role, initials FROM users'),
            pool.query('SELECT * FROM events ORDER BY title ASC'),
            pool.query('SELECT * FROM tickets ORDER BY created_at DESC'),
            pool.query('SELECT * FROM financial_transactions'),
            pool.query('SELECT * FROM company_requests')
        ]);

        res.json({
            users: users.rows,
            events: events.rows.map(e => ({ ...e, price: Number(e.price) })),
            tickets: tickets.rows.map(t => ({ ...t, price: Number(t.price) })),
            transactions: transactions.rows.map(tr => ({
                ...tr,
                total_amount: Number(tr.total_amount),
                company_share_80: Number(tr.company_share_80),
                platform_share_20: Number(tr.platform_share_20)
            })),
            companyRequests: requests.rows
        });
    } catch (err) {
        console.error('Erro no /api/v1/state:', err);
        res.status(500).json({ error: err.message });
    }
});

// 2. Login
app.post('/api/v1/login', async (req, res) => {
    const { email, password } = req.body;
    const result = await pool.query(
        'SELECT id, name, email, role, initials FROM users WHERE LOWER(email) = LOWER($1) AND password = $2',
        [email, password]
    );
    if (result.rows.length === 0) return res.status(401).json({ error: 'Credenciais inválidas' });
    res.json(result.rows[0]);
});

// 3. Cadastro
app.post('/api/v1/register', async (req, res) => {
    const { name, email, password } = req.body;
    const id = `usr-${Date.now()}`;
    const initials = name.split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase() || 'U';
    try {
        const result = await pool.query(
            'INSERT INTO users (id, name, email, password, role, initials) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, email, role, initials',
            [id, name, email, password, 'PUBLICO', initials]
        );
        res.status(201).json(result.rows[0]);
    } catch (err) {
        res.status(400).json({ error: 'E-mail já cadastrado.' });
    }
});

// 4. Checkout com Split Financeiro 80/20
app.post('/api/v1/events/:id/purchase', async (req, res) => {
    const { user_id } = req.body;
    const eventId = req.params.id;
    const client = await pool.connect();

    try {
        await client.query('BEGIN');
        const evtRes = await client.query('SELECT * FROM events WHERE id = $1 FOR UPDATE', [eventId]);
        const evt = evtRes.rows[0];

        if (!evt || evt.stock <= 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Ingressos esgotados.' });
        }

        await client.query('UPDATE events SET stock = stock - 1 WHERE id = $1', [eventId]);

        const ticketId = `tkt-${Date.now()}`;
        const qrHash = 'QR-' + crypto.randomBytes(4).toString('hex').toUpperCase();
        const total = Number(evt.price);

        const tktRes = await client.query(
            'INSERT INTO tickets (id, user_id, event_id, event_title, price, qr_hash) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
            [ticketId, user_id, eventId, evt.title, total, qrHash]
        );

        await client.query(
            'INSERT INTO financial_transactions (id, ticket_id, company_id, total_amount, company_share_80, platform_share_20) VALUES ($1, $2, $3, $4, $5, $6)',
            [`fin-${Date.now()}`, ticketId, evt.company_id, total, total * 0.80, total * 0.20]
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

// 5. Validador de Portaria Antifraude
app.post('/api/v1/tickets/validate', async (req, res) => {
    const { qr_hash } = req.body;
    const result = await pool.query('SELECT * FROM tickets WHERE qr_hash = $1', [qr_hash]);
    const ticket = result.rows[0];

    if (!ticket) return res.status(404).json({ status: 'NOT_FOUND', error: 'Código inexistente no sistema.' });
    if (ticket.is_used) return res.status(400).json({ status: 'USED', error: 'ALERTA: Ingresso já utilizado anteriormente na portaria.' });

    await pool.query('UPDATE tickets SET is_used = TRUE WHERE id = $1', [ticket.id]);
    res.json({ status: 'VALIDATED', message: `Bilhete "${ticket.event_title}" validado e queimado com sucesso!` });
});

// 6. Criar Evento (Empresa)
app.post('/api/v1/events', async (req, res) => {
    const { company_id, title, category, price, stock, img } = req.body;
    const id = `evt-${Date.now()}`;
    const result = await pool.query(
        'INSERT INTO events (id, company_id, title, category, price, stock, img) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
        [id, company_id, title, category, price, stock, img]
    );
    res.status(201).json(result.rows[0]);
});

app.put('/api/v1/events/:id', async (req, res) => {
    const { id } = req.params;
    const { title, category, price, stock, img } = req.body;

    if (!title || isNaN(price) || isNaN(stock)) {
        return res.status(400).json({ error: 'Dados inválidos para atualizar o evento.' });
    }

    try {
        const result = await pool.query(
            `UPDATE events 
             SET title = $1,
                 category = $2,
                 price = $3,
                 stock = $4,
                 img = $5
             WHERE id = $6
             RETURNING *`,
            [title, category, price, stock, img, id]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({ error: 'Evento não encontrado no banco.' });
        }

        res.json(result.rows[0]);
    } catch (err) {
        console.error('Erro ao atualizar evento:', err);
        res.status(500).json({ error: 'Erro interno ao salvar alterações do evento.' });
    }
});

module.exports = app;