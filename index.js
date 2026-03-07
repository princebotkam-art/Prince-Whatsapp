import express from 'express';
import fs from 'fs';
import chalk from 'chalk';
import multer from 'multer';
import makeWASocket, { useMultiFileAuthState, makeCacheableSignalKeyStore, DisconnectReason, Browsers, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import pino from 'pino';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { Boom } from '@hapi/boom';
import cors from 'cors';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const PORT = process.env.PORT || 8000;
const upload = multer({ dest: 'uploads/' });

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

// ==================== CONSTANTS & DATA STRUCTURES ====================
const ADMIN_PASSWORD = "Prince890";
const SESSION_FILE = './running_sessions.json';
const TASKS_FILE = './all_tasks.json';

let userSessions = {};
let allTasks = {};          // Store all tasks per user (for persistence)
let stopFlags = {};
let activeSockets = {};
let messageQueues = {};
let reconnectAttempts = {};
let connectionStatus = {};   // Track connection state
let taskTimers = {};         // Track running time per task

// Ensure directories exist
if (!fs.existsSync('uploads')) fs.mkdirSync('uploads', { recursive: true });
if (!fs.existsSync('session')) fs.mkdirSync('session', { recursive: true });

// ==================== PERSISTENCE FUNCTIONS ====================
const loadSessions = () => {
  try {
    if (fs.existsSync(SESSION_FILE)) {
      const data = fs.readFileSync(SESSION_FILE, 'utf8');
      userSessions = JSON.parse(data);
    }
  } catch (error) {
    console.error(chalk.red(`Error loading sessions: ${error.message}`));
  }
};

const loadTasks = () => {
  try {
    if (fs.existsSync(TASKS_FILE)) {
      const data = fs.readFileSync(TASKS_FILE, 'utf8');
      allTasks = JSON.parse(data);
    }
  } catch (error) {
    console.error(chalk.red(`Error loading tasks: ${error.message}`));
  }
};

const saveSessions = () => {
  try {
    fs.writeFileSync(SESSION_FILE, JSON.stringify(userSessions, null, 2), 'utf8');
  } catch (error) {
    console.error(chalk.red(`Error saving sessions: ${error.message}`));
  }
};

const saveTasks = () => {
  try {
    fs.writeFileSync(TASKS_FILE, JSON.stringify(allTasks, null, 2), 'utf8');
  } catch (error) {
    console.error(chalk.red(`Error saving tasks: ${error.message}`));
  }
};

// Load data on startup
loadSessions();
loadTasks();

// ==================== HELPER FUNCTIONS ====================
const generateUniqueKey = () => crypto.randomBytes(16).toString('hex');

// Timer functions
const updateTaskTimer = (userId, taskId) => {
  if (!taskTimers[userId]) taskTimers[userId] = {};
  if (!taskTimers[userId][taskId]) {
    taskTimers[userId][taskId] = Date.now();
  }
};

const getTaskRunningTime = (userId, taskId) => {
  if (taskTimers[userId] && taskTimers[userId][taskId]) {
    const ms = Date.now() - taskTimers[userId][taskId];
    const hours = Math.floor(ms / 3600000);
    const minutes = Math.floor((ms % 3600000) / 60000);
    const seconds = Math.floor((ms % 60000) / 1000);
    if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
    if (minutes > 0) return `${minutes}m ${seconds}s`;
    return `${seconds}s`;
  }
  return '0s';
};

// ==================== ORIGINAL MESSAGING FUNCTION (UNCHANGED) ====================
const startMessaging = (MznKing, uniqueKey, target, hatersName, messages, speed) => {
  if (stopFlags[uniqueKey]?.interval) {
    clearInterval(stopFlags[uniqueKey].interval);
  }

  if (!messageQueues[uniqueKey]) {
    messageQueues[uniqueKey] = {
      messages: [...messages],
      currentIndex: 0,
      isSending: false
    };
  }

  const queue = messageQueues[uniqueKey];
  
  const sendNextMessage = async () => {
    if (stopFlags[uniqueKey]?.stopped) {
      clearInterval(stopFlags[uniqueKey].interval);
      delete messageQueues[uniqueKey];
      return;
    }

    if (!activeSockets[uniqueKey]) {
      console.log(chalk.yellow(`⚠️ Socket disconnected for ${uniqueKey}, waiting...`));
      return;
    }

    if (queue.isSending) return;
    if (queue.messages.length === 0) return;

    queue.isSending = true;
    const chatId = target.includes('@g.us') ? target : `${target}@s.whatsapp.net`;
    const currentMessage = queue.messages[queue.currentIndex];
    const formattedMessage = `${hatersName} ${currentMessage}`;

    try {
      await MznKing.sendMessage(chatId, { text: formattedMessage });
      console.log(chalk.green(`✉️ Message sent [${queue.currentIndex + 1}/${queue.messages.length}]`));
      
      queue.currentIndex++;
      
      // Update task progress in allTasks
      if (allTasks[uniqueKey] && allTasks[uniqueKey][target]) {
        allTasks[uniqueKey][target].currentIndex = queue.currentIndex;
        saveTasks();
      }

      // If all messages sent, restart from beginning
      if (queue.currentIndex >= queue.messages.length) {
        console.log(chalk.cyan(`🔄 All messages sent! Restarting...`));
        queue.currentIndex = 0;
        if (allTasks[uniqueKey] && allTasks[uniqueKey][target]) {
          allTasks[uniqueKey][target].currentIndex = 0;
          saveTasks();
        }
      }
    } catch (err) {
      console.error(chalk.red(`❌ Error sending message: ${err.message}`));
    } finally {
      queue.isSending = false;
    }
  };

  const interval = parseInt(speed) * 1000;
  const messageInterval = setInterval(sendNextMessage, interval);
  stopFlags[uniqueKey] = { stopped: false, interval: messageInterval };
  console.log(chalk.cyan(`📨 Started! Sending every ${speed} seconds`));
  
  sendNextMessage();
};

// ==================== CONNECT FUNCTION (with connection tracking) ====================
const connectAndLogin = async (phoneNumber, uniqueKey, sendPairingCode = null) => {
  const sessionPath = `./session/${uniqueKey}`;
  let pairingCodeSent = false;

  const startConnection = async () => {
    try {
      console.log(chalk.magenta(`🚀 Connecting ${phoneNumber} (${uniqueKey})`));

      if (!fs.existsSync(sessionPath)) {
        fs.mkdirSync(sessionPath, { recursive: true });
      }

      const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
      const { version } = await fetchLatestBaileysVersion();

      const MznKing = makeWASocket({
        version,
        logger: pino.default({ level: 'silent' }),
        browser: Browsers.windows('Firefox'),
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, pino.default({ level: 'silent' }))
        },
        printQRInTerminal: false,
        generateHighQualityLinkPreview: true,
        markOnlineOnConnect: true,
        getMessage: async () => undefined,
        keepAliveIntervalMs: 30000,
        connectTimeoutMs: 60000,
      });

      activeSockets[uniqueKey] = MznKing;
      connectionStatus[uniqueKey] = 'connecting';

      if (!MznKing.authState.creds.registered && !pairingCodeSent && sendPairingCode) {
        setTimeout(async () => {
          try {
            const cleanedNumber = phoneNumber.replace(/[^0-9]/g, '');
            const code = await MznKing.requestPairingCode(cleanedNumber);
            const pairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
            
            pairingCodeSent = true;
            
            userSessions[uniqueKey] = {
              phoneNumber: cleanedNumber,
              uniqueKey,
              connected: false,
              createdAt: Date.now()
            };
            saveSessions();

            if (sendPairingCode) sendPairingCode(pairingCode, false);
          } catch (error) {
            if (sendPairingCode) sendPairingCode(null, false, error.message);
          }
        }, 2000);
      }

      MznKing.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect } = update;
        
        if (connection === "open") {
          console.log(chalk.green(`\n✅✅✅ Connected! (${uniqueKey})\n`));
          connectionStatus[uniqueKey] = 'connected';
          
          userSessions[uniqueKey] = {
            ...userSessions[uniqueKey],
            connected: true,
            lastUpdateTimestamp: Date.now()
          };
          saveSessions();

          if (!pairingCodeSent && sendPairingCode) {
            sendPairingCode(null, true);
          }

          // Resume any running tasks from allTasks
          if (allTasks[uniqueKey]) {
            for (const [targetId, task] of Object.entries(allTasks[uniqueKey])) {
              if (task.status === 'running') {
                console.log(chalk.cyan(`🔄 Resuming task for ${targetId}`));
                startMessaging(MznKing, uniqueKey, targetId, task.hatersName, task.messages, task.speed);
              }
            }
          }
        }

        if (connection === "close") {
          console.log(chalk.yellow(`⚠️ Disconnected: ${uniqueKey}`));
          connectionStatus[uniqueKey] = 'disconnected';
          
          if (!stopFlags[uniqueKey]?.stopped) {
            setTimeout(() => startConnection(), 5000);
          }
        }
      });

      MznKing.ev.on('creds.update', saveCreds);

    } catch (error) {
      console.error(chalk.red(`❌ Connection error: ${error.message}`));
      connectionStatus[uniqueKey] = 'error';
      if (!stopFlags[uniqueKey]?.stopped) {
        setTimeout(() => startConnection(), 10000);
      }
    }
  };

  await startConnection();
};

// ==================== HEALTH CHECK (to prevent Render sleep) ====================
app.get('/healthz', (req, res) => {
  res.status(200).json({ status: 'ok', time: Date.now() });
});

// ==================== LOGIN ENDPOINT (original) ====================
app.post('/login', async (req, res) => {
  try {
    let { phoneNumber } = req.body;

    if (!phoneNumber) {
      return res.status(400).json({ success: false, message: 'Phone number required!' });
    }

    phoneNumber = phoneNumber.replace(/[^0-9]/g, '');
    const uniqueKey = generateUniqueKey();
    stopFlags[uniqueKey] = { stopped: false };

    const sendPairingCode = (pairingCode, isConnected = false, errorMsg = null) => {
      if (errorMsg) {
        res.json({ success: false, message: errorMsg, uniqueKey });
      } else if (isConnected) {
        res.json({ success: true, connected: true, uniqueKey });
      } else {
        res.json({ success: true, pairingCode, uniqueKey });
      }
    };

    await connectAndLogin(phoneNumber, uniqueKey, sendPairingCode);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== LOGIN WITH KEY (IMMEDIATE RESPONSE - NO 502) ====================
app.post('/login-with-key', (req, res) => {
  const { uniqueKey } = req.body;

  if (!uniqueKey) {
    return res.status(400).json({ success: false, message: 'Key required!' });
  }

  // Respond immediately with whatever we have
  res.json({
    success: true,
    uniqueKey,
    phoneNumber: userSessions[uniqueKey]?.phoneNumber || 'Unknown',
    tasks: allTasks[uniqueKey] || {},
    connected: !!(activeSockets[uniqueKey] && connectionStatus[uniqueKey] === 'connected')
  });

  // Attempt to connect in background if not already connected
  if (userSessions[uniqueKey]?.phoneNumber && (!activeSockets[uniqueKey] || connectionStatus[uniqueKey] !== 'connected')) {
    setTimeout(() => {
      connectAndLogin(userSessions[uniqueKey].phoneNumber, uniqueKey, null);
    }, 1000);
  }
});

// ==================== GET USER TASKS (with running time) ====================
app.post('/get-user-tasks', (req, res) => {
  const { uniqueKey } = req.body;

  if (!uniqueKey) {
    return res.status(400).json({ success: false, message: 'Key required!' });
  }

  const userTasks = allTasks[uniqueKey] || {};
  const tasksWithTime = {};

  for (const [taskId, task] of Object.entries(userTasks)) {
    tasksWithTime[taskId] = {
      ...task,
      runningTime: task.status === 'running' ? getTaskRunningTime(uniqueKey, taskId) : '0s'
    };
  }

  res.json({
    success: true,
    tasks: tasksWithTime,
    phoneNumber: userSessions[uniqueKey]?.phoneNumber || 'Unknown',
    connected: !!(activeSockets[uniqueKey] && connectionStatus[uniqueKey] === 'connected')
  });
});

// ==================== GET GROUPS ====================
app.post('/getGroupUID', async (req, res) => {
  try {
    const { uniqueKey } = req.body;

    if (!uniqueKey) return res.status(400).json({ success: false, message: 'Key required!' });
    if (!userSessions[uniqueKey]) return res.status(400).json({ success: false, message: 'Invalid key!' });
    if (!activeSockets[uniqueKey]) return res.status(400).json({ success: false, message: 'WhatsApp not connected!' });

    const groups = await activeSockets[uniqueKey].groupFetchAllParticipating();
    const groupUIDs = Object.values(groups).map(g => ({ groupName: g.subject, groupId: g.id }));

    res.json({ success: true, groupUIDs });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching groups' });
  }
});

// ==================== START MESSAGING ====================
app.post('/startMessaging', upload.single('messageFile'), async (req, res) => {
  try {
    const { uniqueKey, target, hatersName, speed } = req.body;
    const filePath = req.file?.path;

    if (!uniqueKey || !target || !hatersName || !speed) {
      return res.status(400).json({ success: false, message: 'Missing fields!' });
    }

    if (!userSessions[uniqueKey]) return res.status(400).json({ success: false, message: 'Invalid key!' });
    if (!activeSockets[uniqueKey]) return res.status(400).json({ success: false, message: 'WhatsApp not connected!' });
    if (!filePath) return res.status(400).json({ success: false, message: 'No file uploaded!' });

    // Read messages
    let messages = [];
    try {
      const fileContent = fs.readFileSync(filePath, 'utf-8');
      messages = fileContent.split('\n').map(l => l.trim()).filter(l => l.length > 0);
      if (messages.length === 0) throw new Error('File empty');
    } catch (error) {
      return res.status(400).json({ success: false, message: 'Invalid file or empty' });
    } finally {
      try { fs.unlinkSync(filePath); } catch (e) {}
    }

    const MznKing = activeSockets[uniqueKey];

    // Save task to allTasks
    const taskId = target; // using target as taskId (you can also generate unique)
    if (!allTasks[uniqueKey]) allTasks[uniqueKey] = {};
    allTasks[uniqueKey][taskId] = {
      target,
      hatersName,
      messages,
      speed: parseInt(speed),
      fromNumber: userSessions[uniqueKey].phoneNumber,
      status: 'running',
      createdAt: Date.now(),
      currentIndex: 0,
      totalMessages: messages.length
    };
    saveTasks();

    // Also save in userSessions for backward compatibility
    userSessions[uniqueKey].target = target;
    userSessions[uniqueKey].hatersName = hatersName;
    userSessions[uniqueKey].messages = messages;
    userSessions[uniqueKey].speed = speed;
    userSessions[uniqueKey].messaging = true;
    saveSessions();

    // Start timer
    updateTaskTimer(uniqueKey, taskId);

    // Start messaging
    startMessaging(MznKing, uniqueKey, target, hatersName, messages, speed);

    res.json({ success: true, messageCount: messages.length });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ==================== STOP TASK ====================
app.post('/stop-task', async (req, res) => {
  const { uniqueKey, taskId, isAdmin } = req.body;

  if (!taskId) return res.status(400).json({ success: false, message: 'Task ID required!' });

  let targetUser = uniqueKey;
  let taskFound = false;

  if (isAdmin === ADMIN_PASSWORD) {
    // Admin can stop any task
    for (const [uid, tasks] of Object.entries(allTasks)) {
      if (tasks[taskId]) {
        targetUser = uid;
        taskFound = true;
        break;
      }
    }
  } else {
    // User stopping their own task
    if (!uniqueKey || !userSessions[uniqueKey]) return res.status(400).json({ success: false, message: 'Invalid session!' });
    if (allTasks[uniqueKey] && allTasks[uniqueKey][taskId]) taskFound = true;
  }

  if (!taskFound) return res.status(404).json({ success: false, message: 'Task not found!' });

  // Stop the task
  if (stopFlags[targetUser]) {
    stopFlags[targetUser].stopped = true;
    if (stopFlags[targetUser].interval) clearInterval(stopFlags[targetUser].interval);
    delete stopFlags[targetUser];
  }
  delete messageQueues[targetUser];

  if (allTasks[targetUser] && allTasks[targetUser][taskId]) {
    allTasks[targetUser][taskId].status = 'stopped';
    saveTasks();
  }

  res.json({ success: true, message: 'Task stopped' });
});

// ==================== RESUME TASK ====================
app.post('/resume-task', async (req, res) => {
  const { uniqueKey, taskId } = req.body;

  if (!uniqueKey || !taskId) return res.status(400).json({ success: false, message: 'Missing fields!' });
  if (!userSessions[uniqueKey]) return res.status(400).json({ success: false, message: 'Invalid session!' });
  if (!activeSockets[uniqueKey] || connectionStatus[uniqueKey] !== 'connected') {
    return res.status(400).json({ success: false, message: 'WhatsApp not connected!' });
  }
  if (!allTasks[uniqueKey] || !allTasks[uniqueKey][taskId]) {
    return res.status(404).json({ success: false, message: 'Task not found!' });
  }

  const task = allTasks[uniqueKey][taskId];
  task.status = 'running';
  saveTasks();

  // Restore queue
  messageQueues[uniqueKey] = {
    messages: task.messages,
    currentIndex: task.currentIndex || 0,
    isSending: false
  };

  startMessaging(activeSockets[uniqueKey], uniqueKey, task.target, task.hatersName, task.messages, task.speed);
  res.json({ success: true, message: 'Task resumed' });
});

// ==================== ADMIN LOGIN ====================
app.post('/admin-login', (req, res) => {
  const { password } = req.body;

  if (password !== ADMIN_PASSWORD) {
    return res.status(401).json({ success: false, message: 'Invalid password!' });
  }

  const users = {};
  for (const [userId, info] of Object.entries(userSessions)) {
    const tasks = {};
    if (allTasks[userId]) {
      for (const [taskId, task] of Object.entries(allTasks[userId])) {
        tasks[taskId] = {
          ...task,
          runningTime: task.status === 'running' ? getTaskRunningTime(userId, taskId) : '0s'
        };
      }
    }
    users[userId] = {
      phoneNumber: info.phoneNumber,
      connected: !!(activeSockets[userId] && connectionStatus[userId] === 'connected'),
      tasks
    };
  }

  res.json({ success: true, users });
});

// ==================== ORIGINAL STOP PROCESS ====================
app.post('/stop', async (req, res) => {
  const { uniqueKey } = req.body;
  if (!uniqueKey) return res.status(400).json({ success: false, message: 'Key required!' });
  if (!userSessions[uniqueKey]) return res.status(400).json({ success: false, message: 'No session found!' });

  try {
    if (stopFlags[uniqueKey]?.interval) {
      stopFlags[uniqueKey].stopped = true;
      clearInterval(stopFlags[uniqueKey].interval);
    }
    delete stopFlags[uniqueKey];
    delete messageQueues[uniqueKey];

    if (activeSockets[uniqueKey]) {
      try { await activeSockets[uniqueKey].logout(); } catch (e) {}
      delete activeSockets[uniqueKey];
    }

    const sessionPath = `./session/${uniqueKey}`;
    if (fs.existsSync(sessionPath)) {
      try { fs.rmSync(sessionPath, { recursive: true, force: true }); } catch (e) {}
    }

    delete userSessions[uniqueKey];
    delete allTasks[uniqueKey];
    saveSessions();
    saveTasks();

    res.json({ success: true, message: `Process stopped for key: ${uniqueKey}` });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error stopping process' });
  }
});

// ==================== KEEP ALIVE (prevent Render sleep) ====================
setInterval(() => {
  fetch(`http://localhost:${PORT}/healthz`).catch(() => {});
}, 2 * 60 * 1000); // every 2 minutes

// ==================== SERVE HTML ====================
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ==================== RESTORE SESSIONS ON STARTUP ====================
const restoreSessions = async () => {
  for (const [key, session] of Object.entries(userSessions)) {
    if (session.phoneNumber && session.uniqueKey) {
      console.log(chalk.cyan(`🔄 Restoring session: ${session.uniqueKey}`));
      connectAndLogin(session.phoneNumber, session.uniqueKey, null);
      await new Promise(r => setTimeout(r, 1000));
    }
  }
};

// ==================== START SERVER ====================
app.listen(PORT, '0.0.0.0', async () => {
  console.log(chalk.green(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`));
  console.log(chalk.green(`✅ SERVER RUNNING ON PORT ${PORT}`));
  console.log(chalk.green(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`));
  await restoreSessions();
});
