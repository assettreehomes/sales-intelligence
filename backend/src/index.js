import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

// Queue + retry imports
import { proQueue, flashQueue } from './services/queues.js';
import { startAutoRetry } from './services/autoRetry.js';
import { startReanalyzeQueue } from './services/reanalyzeQueue.js';
import { startNumberRequestSummary } from './services/numberRequestSummary.js';
import { resetStuckTickets } from './services/stuckTickets.js';

// Route imports
import authRoutes from './routes/auth.js';
import ticketRoutes from './routes/tickets.js';
import draftRoutes from './routes/drafts.js';
import excuseRoutes from './routes/excuses.js';
import trainingRoutes from './routes/training.js';
import userRoutes from './routes/users.js';
import activityLogRoutes from './routes/activityLog.js';
import analyticsRoutes from './routes/analytics.js';
import employeeRoutes from './routes/employee.js';
import webhookRoutes from './routes/webhooks.js';
import mcubeRoutes from './routes/mcube.js';
import reportRoutes from './routes/reports.js';
import telecmiRoutes from './routes/telecmi.js';
import presalesRoutes from './routes/presales.js';
import queueRoutes from './routes/queue.js';
import deviceRoutes from './routes/devices.js';
import integrationRoutes from './routes/integrations.js';

// Load environment variables
const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '../.env') });

const app = express();
app.set('trust proxy', true); // Cloud Run sits behind a load balancer — trust x-forwarded-for
const PORT = process.env.PORT || 3001;

// Middleware
const allowedOrigins = [
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:3002',
    'https://one.assettreehomes.com', // dashboard custom domain on Vercel
    ...(process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',').map(o => o.trim()) : []),
];

app.use(cors({
    origin: function (origin, callback) {
        // Allow requests with no origin (like mobile apps or curl requests)
        if (!origin) return callback(null, true);

        // Allow all Vercel deployments (*.vercel.app)
        if (origin.endsWith('.vercel.app')) {
            return callback(null, true);
        }

        // Check against allowed origins list
        if (allowedOrigins.includes(origin)) {
            return callback(null, true);
        }

        callback(new Error('Not allowed by CORS'));
    },
    credentials: true
}));
app.use(express.json());

// Request logging
app.use((req, res, next) => {
    console.log(`${new Date().toISOString()} ${req.method} ${req.path}`);
    next();
});

// Health check
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        version: '2.1.0',
        environment: process.env.NODE_ENV || 'development',
        vertexQueue: {
            pro:   proQueue.getQueueStats(),
            flash: flashQueue.getQueueStats(),
        }
    });
});

// Routes
app.use('/auth', authRoutes);
app.use('/tickets', ticketRoutes);
app.use('/drafts', draftRoutes);
app.use('/excuses', excuseRoutes);
app.use('/training', trainingRoutes);
app.use('/users', userRoutes);
app.use('/activity-log', activityLogRoutes);
app.use('/analytics', analyticsRoutes);
app.use('/employee', employeeRoutes);
app.use('/webhooks', webhookRoutes);
app.use('/reports', reportRoutes);
app.use('/telecmi', telecmiRoutes);
app.use('/mcube', mcubeRoutes);
app.use('/presales', presalesRoutes);
app.use('/admin/queue', queueRoutes);
app.use('/devices', deviceRoutes);
app.use('/integrations', integrationRoutes);

// Error handler
app.use((err, req, res, next) => {
    console.error('Server error:', err);
    // Keep the right status for client mistakes: bad JSON (400), body too large
    // or an upload over the size limit (413), a blocked browser origin (403).
    let status = Number(err.status || err.statusCode) || 500;
    if (err.name === 'MulterError') status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    if (err.message === 'Not allowed by CORS') status = 403;
    if (status < 400 || status > 599) status = 500;
    res.status(status).json({
        error: status >= 500 ? 'Internal server error' : (err.message || 'Bad request'),
        ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
    });
});

// Last line of defence for the single instance: log instead of exiting, so one
// stray rejection cannot drop both in-memory analysis queues.
process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection:', reason);
});

// 404 handler
app.use((req, res) => {
    res.status(404).json({ error: 'Not found' });
});

// Start server
app.listen(PORT, () => {
    console.log(`
╔═══════════════════════════════════════════════════╗
║        ANTIGRAVITY - Sales Audio Intelligence      ║
║        v2.1 - Force Deploy for Comparison Fix      ║
╠═══════════════════════════════════════════════════╣
║  Server: http://localhost:${PORT}                      ║
║  Environment: ${(process.env.NODE_ENV || 'development').padEnd(32)}║
║  Supabase: ${process.env.SUPABASE_URL ? '✅ Connected' : '❌ Not configured'}                        ║
║  GCS: ${process.env.GCS_PROJECT_ID ? '✅ ' + process.env.GCS_PROJECT_ID : '❌ Not configured'}              ║
║  Vertex AI: ${process.env.VERTEX_LOCATION || 'us-central1'}                           ║
╚═══════════════════════════════════════════════════╝
    `);

    // On every startup, reset tickets a previous revision or crash left in flight
    // (presales calls and site visits, plus TeleCMI calls whose recording download
    // never finished). autoRetry picks the presales ones up on its next cycle;
    // failed site visits can be re-analysed from the dashboard.
    resetStuckTickets('Reset on startup: previous revision left ticket in-flight', {
        olderThanMs: 5 * 60 * 1000,
        includeTelecmiUploads: true
    }).catch(err => console.warn('Startup cleanup failed:', err.message));

    startAutoRetry();
    startReanalyzeQueue();
    startNumberRequestSummary();
});

export default app;
