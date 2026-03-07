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

// Configure multer
const storage = multer.diskStorage({
  destination: 'uploads/',
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, uniqueSuffix + '.txt');
  }
});

const upload = multer({ 
  storage: storage,
  limits: { fileSize: 5 * 1024 * 1024 }
});

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

// Constants
const ADMIN_PASSWORD = "Prince890";
const SESSION_FILE = './running_sessions.json';
const TASKS_FILE = './all_tasks.json';

// Data structures
let userSessions = {};
let allTasks = {};
let stopFlags = {};
let activeSockets = {};
let messageQueues = {};
let connectionStatus = {};
let taskTimers = {};

// Ensure directories
if (!fs.existsSync('uploads')) fs.mkdirSync('uploads', { recursive: true });
if (!fs.existsSync('session')) fs.mkdirSync('session', { recursive: true });

// Load/Save functions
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

// Load data
loadSessions();
loadTasks();

const generateUniqueKey = () => {
  return crypto.randomBytes(16).toString('hex'); 
};

// Timer functions
const updateTaskTimer = (userId, taskId) => {
  if (!taskTimers[userId]) taskTimers[userId] = {};
  taskTimers[userId][taskId] = { startTime: Date.now() };
};

const getTaskRunningTime = (userId, taskId) => {
  if (taskTimers[userId] && taskTimers[userId][taskId]) {
    const ms = Date.now() - taskTimers[userId][taskId].startTime;
    const hours = Math.floor(ms / 3600000);
    const minutes = Math.floor((ms % 3600000) / 60000);
    const seconds = Math.floor((ms % 60000) / 1000);
    
    if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
    if (minutes > 0) return `${minutes}m ${seconds}s`;
    return `${seconds}s`;
  }
  return '0s';
};

// ========== MESSAGING FUNCTION ==========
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

    if (!activeSockets[uniqueKey]) return;
    if (queue.isSending) return;
    if (queue.messages.length === 0) return;

    queue.isSending = true;
    const chatId = target.includes('@g.us') ? target : `${target}@s.whatsapp.net`;
    const currentMessage = queue.messages[queue.currentIndex];
    const formattedMessage = `${hatersName} ${currentMessage}`;

    try {
      await MznKing.sendMessage(chatId, { text: formattedMessage });
      console.log(chalk.green(`✅ Message ${queue.currentIndex + 1}/${queue.messages.length} sent`));
      
      queue.currentIndex++;
      
      if (allTasks[uniqueKey] && allTasks[uniqueKey][target]) {
        allTasks[uniqueKey][target].currentIndex = queue.currentIndex;
        saveTasks();
      }
      
      updateTaskTimer(uniqueKey, target);
      
      if (queue.currentIndex >= queue.messages.length) {
        console.log(chalk.cyan(`🔄 Restarting from message 1`));
        queue.currentIndex = 0;
        if (allTasks[uniqueKey] && allTasks[uniqueKey][target]) {
          allTasks[uniqueKey][target].currentIndex = 0;
          saveTasks();
        }
      }
    } catch (err) {
      console.error(chalk.red(`❌ Error: ${err.message}`));
    } finally {
      queue.isSending = false;
    }
  };

  const interval = parseInt(speed) * 1000;
  const messageInterval = setInterval(sendNextMessage, interval);
  stopFlags[uniqueKey] = { stopped: false, interval: messageInterval };
  console.log(chalk.cyan(`📨 Started - ${speed}s interval`));
  
  sendNextMessage();
};

// ========== CONNECT FUNCTION ==========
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

      // Request pairing code if needed
      if (!MznKing.authState.creds.registered && !pairingCodeSent && sendPairingCode) {
        setTimeout(async () => {
          try {
            const cleanedNumber = phoneNumber.replace(/[^0-9]/g, '');
            const code = await MznKing.requestPairingCode(cleanedNumber);
            const pairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
            
            pairingCodeSent = true;
            
            userSessions[uniqueKey] = {
              phoneNumber: cleanedNumber,
              uniqueKey: uniqueKey,
              connected: false,
              createdAt: Date.now()
            };
            saveSessions();

            if (sendPairingCode) {
              sendPairingCode(pairingCode, false);
            }
          } catch (error) {
            if (sendPairingCode) {
              sendPairingCode(null, false, error.message);
            }
          }
        }, 2000);
      }

      MznKing.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect } = update;
        
        if (connection === "open") {
          console.log(chalk.green(`\n✅✅✅ Connected! (${uniqueKey})\n`));
          connectionStatus[uniqueKey] = 'connected';
          activeSockets[uniqueKey] = MznKing;
          
          if (userSessions[uniqueKey]) {
            userSessions[uniqueKey].connected = true;
            saveSessions();
          }

          if (!pairingCodeSent && sendPairingCode) {
            sendPairingCode(null, true);
          }

          // Resume tasks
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
      console.error(chalk.red(`❌ Error: ${error.message}`));
      connectionStatus[uniqueKey] = 'error';
      if (!stopFlags[uniqueKey]?.stopped) {
        setTimeout(() => startConnection(), 10000);
      }
    }
  };

  await startConnection();
};

// ========== HEALTH CHECK ==========
app.get('/healthz', (req, res) => {
  res.json({ status: 'ok', time: Date.now() });
});

// ========== LOGIN ==========
app.post('/login', async (req, res) => {
  try {
    let { phoneNumber } = req.body;

    if (!phoneNumber) {
      return res.status(400).json({ success: false, message: 'Phone number required!' });
    }

    phoneNumber = phoneNumber.replace(/[^0-9]/g, '');
    const uniqueKey = generateUniqueKey();
    stopFlags[uniqueKey] = { stopped: false };

    const sendResponse = (pairingCode, isConnected = false, errorMsg = null) => {
      if (errorMsg) {
        res.json({ success: false, message: errorMsg, uniqueKey });
      } else if (isConnected) {
        res.json({ success: true, connected: true, uniqueKey });
      } else {
        res.json({ success: true, pairingCode, uniqueKey });
      }
    };

    await connectAndLogin(phoneNumber, uniqueKey, sendResponse);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ========== LOGIN WITH KEY ==========
app.post('/login-with-key', async (req, res) => {
  try {
    const { uniqueKey } = req.body;

    if (!uniqueKey) {
      return res.status(400).json({ success: false, message: 'Unique key required!' });
    }

    if (!userSessions[uniqueKey]) {
      return res.status(404).json({ success: false, message: 'Invalid key!' });
    }

    const sessionPath = `./session/${uniqueKey}`;
    if (!fs.existsSync(sessionPath)) {
      return res.status(404).json({ success: false, message: 'Session not found!' });
    }

    const userData = userSessions[uniqueKey];
    
    console.log(chalk.cyan(`🔑 Key login: ${uniqueKey}`));
    
    // Reconnect
    await connectAndLogin(userData.phoneNumber, uniqueKey, null);

    // Wait for connection
    let connected = false;
    for (let i = 0; i < 15; i++) {
      if (activeSockets[uniqueKey] && connectionStatus[uniqueKey] === 'connected') {
        connected = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }

    res.json({
      success: true,
      uniqueKey,
      phoneNumber: userData.phoneNumber,
      tasks: allTasks[uniqueKey] || {},
      connected
    });

  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ========== GET USER TASKS ==========
app.post('/get-user-tasks', async (req, res) => {
  try {
    const { uniqueKey } = req.body;

    if (!uniqueKey || !userSessions[uniqueKey]) {
      return res.status(400).json({ success: false, message: 'Invalid key!' });
    }

    const tasksWithTime = {};
    const userTasks = allTasks[uniqueKey] || {};
    
    for (const [taskId, task] of Object.entries(userTasks)) {
      tasksWithTime[taskId] = {
        ...task,
        runningTime: task.status === 'running' ? getTaskRunningTime(uniqueKey, taskId) : '0s'
      };
    }

    res.json({
      success: true,
      tasks: tasksWithTime,
      phoneNumber: userSessions[uniqueKey].phoneNumber,
      connected: !!(activeSockets[uniqueKey] && connectionStatus[uniqueKey] === 'connected')
    });

  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ========== GET GROUPS ==========
app.post('/getGroupUID', async (req, res) => {
  try {
    const { uniqueKey } = req.body;

    if (!uniqueKey || !userSessions[uniqueKey]) {
      return res.status(400).json({ success: false, message: 'Invalid key!' });
    }

    if (!activeSockets[uniqueKey]) {
      // Try to reconnect
      if (userSessions[uniqueKey]?.phoneNumber) {
        await connectAndLogin(userSessions[uniqueKey].phoneNumber, uniqueKey, null);
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
      
      if (!activeSockets[uniqueKey]) {
        return res.status(400).json({ success: false, message: 'WhatsApp not connected!' });
      }
    }

    connectionStatus[uniqueKey] = 'connected';
    const MznKing = activeSockets[uniqueKey];

    try {
      const groups = await MznKing.groupFetchAllParticipating();
      const groupUIDs = Object.values(groups).map(g => ({
        groupName: g.subject,
        groupId: g.id,
      }));

      res.json({ success: true, groupUIDs });
    } catch (error) {
      res.status(500).json({ success: false, message: 'Error fetching groups' });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ========== START MESSAGING ==========
app.post('/startMessaging', upload.single('messageFile'), async (req, res) => {
  try {
    const { uniqueKey, target, hatersName, speed } = req.body;
    const filePath = req.file?.path;

    if (!uniqueKey || !target || !hatersName || !speed || !filePath) {
      return res.status(400).json({ success: false, message: 'Missing fields!' });
    }

    if (!userSessions[uniqueKey] || !activeSockets[uniqueKey]) {
      return res.status(400).json({ success: false, message: 'WhatsApp not connected!' });
    }

    // Read messages
    const fileContent = fs.readFileSync(filePath, 'utf-8');
    const messages = fileContent.split('\n')
      .map(l => l.trim())
      .filter(l => l.length > 0);
    
    fs.unlinkSync(filePath);

    if (messages.length === 0) {
      return res.status(400).json({ success: false, message: 'File is empty!' });
    }

    // Save task
    const taskData = {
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

    if (!allTasks[uniqueKey]) allTasks[uniqueKey] = {};
    allTasks[uniqueKey][target] = taskData;
    saveTasks();

    updateTaskTimer(uniqueKey, target);
    startMessaging(activeSockets[uniqueKey], uniqueKey, target, hatersName, messages, speed);

    res.json({ success: true, messageCount: messages.length });

  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ========== STOP TASK ==========
app.post('/stop-task', async (req, res) => {
  try {
    const { uniqueKey, taskId, isAdmin } = req.body;

    let targetUser = uniqueKey;
    if (isAdmin === ADMIN_PASSWORD) {
      for (const [uid, tasks] of Object.entries(allTasks)) {
        if (tasks[taskId]) { targetUser = uid; break; }
      }
    }

    if (stopFlags[targetUser]?.interval) {
      stopFlags[targetUser].stopped = true;
      clearInterval(stopFlags[targetUser].interval);
      delete stopFlags[targetUser];
    }

    if (allTasks[targetUser]?.[taskId]) {
      allTasks[targetUser][taskId].status = 'stopped';
      saveTasks();
    }

    res.json({ success: true });

  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ========== RESUME TASK ==========
app.post('/resume-task', async (req, res) => {
  try {
    const { uniqueKey, taskId } = req.body;

    if (!allTasks[uniqueKey]?.[taskId] || !activeSockets[uniqueKey]) {
      return res.status(400).json({ success: false, message: 'Cannot resume!' });
    }

    const task = allTasks[uniqueKey][taskId];
    task.status = 'running';
    saveTasks();

    startMessaging(activeSockets[uniqueKey], uniqueKey, task.target, task.hatersName, task.messages, task.speed);
    res.json({ success: true });

  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ========== ADMIN LOGIN ==========
app.post('/admin-login', async (req, res) => {
  try {
    const { password } = req.body;

    if (password !== ADMIN_PASSWORD) {
      return res.status(401).json({ success: false, message: 'Invalid password!' });
    }

    const users = {};
    for (const [userId, info] of Object.entries(userSessions)) {
      const tasks = {};
      for (const [taskId, task] of Object.entries(allTasks[userId] || {})) {
        tasks[taskId] = {
          ...task,
          runningTime: task.status === 'running' ? getTaskRunningTime(userId, taskId) : '0s'
        };
      }
      users[userId] = {
        phoneNumber: info.phoneNumber,
        connected: !!(activeSockets[userId] && connectionStatus[userId] === 'connected'),
        tasks
      };
    }

    res.json({ success: true, users });

  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ========== STOP PROCESS ==========
app.post('/stop', async (req, res) => {
  const { uniqueKey } = req.body;

  if (!uniqueKey || !userSessions[uniqueKey]) {
    return res.status(400).json({ success: false, message: 'Invalid key!' });
  }

  try {
    if (stopFlags[uniqueKey]?.interval) {
      stopFlags[uniqueKey].stopped = true;
      clearInterval(stopFlags[uniqueKey].interval);
    }
    
    if (activeSockets[uniqueKey]) {
      await activeSockets[uniqueKey].logout();
    }

    delete stopFlags[uniqueKey];
    delete messageQueues[uniqueKey];
    delete activeSockets[uniqueKey];
    delete userSessions[uniqueKey];
    delete allTasks[uniqueKey];
    
    saveSessions();
    saveTasks();

    res.json({ success: true });

  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ========== KEEP ALIVE ==========
setInterval(() => {
  fetch(`http://localhost:${PORT}/healthz`).catch(() => {});
}, 3 * 60 * 1000);

// ========== SERVE HTML ==========
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ========== RESTORE SESSIONS ==========
const restoreSessions = async () => {
  for (const [key, session] of Object.entries(userSessions)) {
    if (session.phoneNumber && session.uniqueKey) {
      console.log(chalk.cyan(`🔄 Restoring: ${session.uniqueKey}`));
      connectAndLogin(session.phoneNumber, session.uniqueKey, null);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
};

// ========== START SERVER ==========
app.listen(PORT, '0.0.0.0', async () => {
  console.log(chalk.green(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`));
  console.log(chalk.green(`✅ SERVER RUNNING ON PORT ${PORT}`));
  console.log(chalk.green(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`));
  await restoreSessions();
});
