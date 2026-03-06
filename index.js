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

// IMPORTANT: Body parsing middleware pehle
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.static('public'));

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: 'uploads/',
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, uniqueSuffix + '.txt');
  }
});

const fileFilter = (req, file, cb) => {
  if (file.mimetype === 'text/plain' || file.originalname.endsWith('.txt')) {
    cb(null, true);
  } else {
    cb(new Error('Only .txt files are allowed!'), false);
  }
};

const upload = multer({ 
  storage: storage,
  fileFilter: fileFilter,
  limits: { fileSize: 5 * 1024 * 1024 }
});

const SESSION_FILE = './running_sessions.json';
const TASKS_FILE = './all_tasks.json';
const ADMIN_PASSWORD = "Prince890";

// Data structures
let userSessions = {};
let allTasks = {};
let stopFlags = {};
let activeSockets = {};
let messageQueues = {};
let reconnectAttempts = {};
let connectionStatus = {};
let taskTimers = {};

// Ensure directories exist
if (!fs.existsSync('uploads')) fs.mkdirSync('uploads', { recursive: true });
if (!fs.existsSync('session')) fs.mkdirSync('session', { recursive: true });

// Load saved data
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

const generateUniqueKey = () => {
  return crypto.randomBytes(16).toString('hex');
};

// Update task timer
const updateTaskTimer = (userId, taskId) => {
  if (!taskTimers[userId]) taskTimers[userId] = {};
  if (!taskTimers[userId][taskId]) {
    taskTimers[userId][taskId] = {
      startTime: Date.now(),
      lastUpdate: Date.now()
    };
  }
};

// ========== FIXED FUNCTION 1: getTaskRunningTime ==========
const getTaskRunningTime = (userId, taskId) => {
  try {
    if (taskTimers[userId] && taskTimers[userId][taskId]) {
      const ms = Date.now() - taskTimers[userId][taskId].startTime;
      const hours = Math.floor(ms / 3600000);
      const minutes = Math.floor((ms % 3600000) / 60000);
      const seconds = Math.floor((ms % 60000) / 1000);
      
      if (hours > 0) {
        return `${hours}h ${minutes}m ${seconds}s`;
      } else if (minutes > 0) {
        return `${minutes}m ${seconds}s`;
      } else {
        return `${seconds}s`;
      }
    }
  } catch (err) {
    console.error(chalk.red(`Timer error: ${err.message}`));
  }
  return '0s';
};

// ========== FIXED FUNCTION 2: startMessagingTask ==========
const startMessagingTask = async (userId, taskId, taskData) => {
  try {
    const { target, hatersName, messages, speed, fromNumber } = taskData;
    const MznKing = activeSockets[userId];
    
    if (!MznKing) return false;

    // Clear old timeout
    if (stopFlags[taskId]?.timeout) {
      clearTimeout(stopFlags[taskId].timeout);
    }

    // Initialize queue
    if (!messageQueues[taskId]) {
      messageQueues[taskId] = {
        messages: [...messages],
        currentIndex: taskData.currentIndex || 0,
        totalMessages: messages.length
      };
    }

    const queue = messageQueues[taskId];
    const delayMs = parseInt(speed) * 1000;
    
    console.log(chalk.magenta(`🚀 Task ${taskId} started - ${speed} second delay`));

    // Start timer
    if (!taskTimers[userId]) taskTimers[userId] = {};
    taskTimers[userId][taskId] = { startTime: Date.now() };

    // Update status
    if (allTasks[userId]?.[taskId]) {
      allTasks[userId][taskId].status = 'running';
      allTasks[userId][taskId].currentIndex = queue.currentIndex;
      saveTasks();
    }

    const sendMessage = async () => {
      try {
        // Stop check
        if (stopFlags[taskId]?.stopped) {
          return;
        }

        // Connection check
        if (!activeSockets[userId] || connectionStatus[userId] !== 'connected') {
          console.log(chalk.yellow(`⏳ Waiting for connection...`));
          stopFlags[taskId] = {
            stopped: false,
            timeout: setTimeout(sendMessage, 5000)
          };
          return;
        }

        // Get current message
        const currentMsg = queue.messages[queue.currentIndex];
        const msgNumber = queue.currentIndex + 1;
        const formattedMsg = `${hatersName} ${currentMsg}`;
        const chatId = target.includes('@g.us') ? target : `${target}@s.whatsapp.net`;

        console.log(chalk.yellow(`📨 Sending message ${msgNumber}/${queue.totalMessages}`));
        
        await MznKing.sendMessage(chatId, { text: formattedMsg });
        
        console.log(chalk.green(`✅ Message ${msgNumber} sent!`));
        
        // Move to next message
        queue.currentIndex++;
        
        // Loop back to start if finished
        if (queue.currentIndex >= queue.messages.length) {
          queue.currentIndex = 0;
          console.log(chalk.cyan(`🔄 All messages sent! Starting from message 1 again...`));
        }
        
        // Update progress
        if (allTasks[userId]?.[taskId]) {
          allTasks[userId][taskId].currentIndex = queue.currentIndex;
          saveTasks();
        }

        // Schedule next message
        console.log(chalk.blue(`⏳ Next message (${queue.currentIndex + 1}) in ${speed} seconds...`));
        
        stopFlags[taskId] = {
          stopped: false,
          timeout: setTimeout(sendMessage, delayMs)
        };

      } catch (err) {
        console.error(chalk.red(`❌ Error: ${err.message}`));
        // Retry on error
        stopFlags[taskId] = {
          stopped: false,
          timeout: setTimeout(sendMessage, delayMs)
        };
      }
    };

    sendMessage();
    return true;
  } catch (err) {
    console.error(chalk.red(`❌ Task start error: ${err.message}`));
    return false;
  }
};

// ========== HEALTH CHECK ENDPOINT ==========
app.get('/healthz', (req, res) => {
  res.status(200).json({ 
    status: 'ok', 
    time: Date.now(),
    uptime: process.uptime(),
    users: Object.keys(userSessions).length,
    tasks: Object.keys(allTasks).length
  });
});

// ========== ROOT ENDPOINT ==========
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ========== LOGIN ENDPOINT ==========
app.post('/login', async (req, res) => {
  try {
    let { phoneNumber } = req.body;

    if (!phoneNumber) {
      return res.status(400).json({ success: false, message: 'Phone number required!' });
    }

    phoneNumber = phoneNumber.replace(/[^0-9]/g, '');
    const userId = generateUniqueKey();

    const sendResponse = (data) => {
      res.json(data);
    };

    await connectAndLogin(phoneNumber, userId, sendResponse);

  } catch (error) {
    console.error(chalk.red(`Login error: ${error.message}`));
    res.status(500).json({ success: false, message: `Server error: ${error.message}` });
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
      return res.status(404).json({ success: false, message: 'Invalid key! No session found.' });
    }

    const sessionPath = `./session/${uniqueKey}`;
    if (!fs.existsSync(sessionPath)) {
      return res.status(404).json({ success: false, message: 'Session files not found!' });
    }

    const userData = userSessions[uniqueKey];
    
    await connectAndLogin(userData.phoneNumber, uniqueKey, null);

    const userTasks = allTasks[uniqueKey] || {};

    res.json({
      success: true,
      message: 'Login successful!',
      uniqueKey: uniqueKey,
      phoneNumber: userData.phoneNumber,
      tasks: userTasks
    });

  } catch (error) {
    console.error(chalk.red(`Key login error: ${error.message}`));
    res.status(500).json({ success: false, message: `Server error: ${error.message}` });
  }
});

// ========== GET USER TASKS ==========
app.post('/get-user-tasks', async (req, res) => {
  try {
    const { uniqueKey } = req.body;

    if (!uniqueKey || !userSessions[uniqueKey]) {
      return res.status(400).json({ success: false, message: 'Invalid session key!' });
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
      phoneNumber: userSessions[uniqueKey].phoneNumber
    });

  } catch (error) {
    console.error(chalk.red(`Get tasks error: ${error.message}`));
    res.status(500).json({ success: false, message: `Server error: ${error.message}` });
  }
});

// ========== GET GROUPS ==========
app.post('/getGroupUID', async (req, res) => {
  try {
    const { uniqueKey } = req.body;

    if (!uniqueKey || !userSessions[uniqueKey]) {
      return res.status(400).json({ success: false, message: 'Invalid session key!' });
    }

    if (!activeSockets[uniqueKey] || connectionStatus[uniqueKey] !== 'connected') {
      return res.status(400).json({ success: false, message: 'WhatsApp not connected!' });
    }

    const MznKing = activeSockets[uniqueKey];

    try {
      const groups = await MznKing.groupFetchAllParticipating();
      const groupUIDs = Object.values(groups).map(group => ({
        groupName: group.subject,
        groupId: group.id,
      }));

      res.json({ success: true, groupUIDs });
    } catch (fetchError) {
      res.status(500).json({ success: false, message: 'Error fetching groups' });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
});

// ========== START MESSAGING ==========
app.post('/startMessaging', upload.single('messageFile'), async (req, res) => {
  try {
    const { uniqueKey, target, hatersName, speed } = req.body;
    const filePath = req.file?.path;

    console.log(chalk.blue(`📥 Start messaging request: ${uniqueKey}`));

    if (!uniqueKey || !target || !hatersName || !speed) {
      return res.status(400).json({ success: false, message: 'Missing required fields!' });
    }

    if (!userSessions[uniqueKey]) {
      return res.status(400).json({ success: false, message: 'Invalid session key!' });
    }

    if (!activeSockets[uniqueKey] || connectionStatus[uniqueKey] !== 'connected') {
      return res.status(400).json({ success: false, message: 'WhatsApp not connected!' });
    }

    if (!filePath) {
      return res.status(400).json({ success: false, message: 'No message file uploaded!' });
    }

    // Read messages
    let messages = [];
    try {
      const fileContent = fs.readFileSync(filePath, 'utf-8');
      messages = fileContent.split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0);
      
      if (messages.length === 0) {
        return res.status(400).json({ success: false, message: 'File is empty!' });
      }
    } catch (error) {
      return res.status(500).json({ success: false, message: 'Error reading file!' });
    } finally {
      try { fs.unlinkSync(filePath); } catch (e) {}
    }

    // Create task
    const taskId = generateUniqueKey().substring(0, 8);
    const taskData = {
      taskId,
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
    allTasks[uniqueKey][taskId] = taskData;
    saveTasks();

    // Start messaging
    await startMessagingTask(uniqueKey, taskId, taskData);

    res.json({
      success: true,
      message: 'Task started successfully!',
      taskId: taskId,
      messageCount: messages.length
    });

  } catch (error) {
    console.error(chalk.red(`Start messaging error: ${error.message}`));
    res.status(500).json({ success: false, message: `Server error: ${error.message}` });
  }
});

// ========== STOP TASK ==========
app.post('/stop-task', async (req, res) => {
  try {
    const { uniqueKey, taskId, isAdmin } = req.body;

    if (!taskId) {
      return res.status(400).json({ success: false, message: 'Task ID required!' });
    }

    let targetUser = uniqueKey;
    let taskFound = false;

    if (isAdmin === ADMIN_PASSWORD) {
      for (const [uid, tasks] of Object.entries(allTasks)) {
        if (tasks[taskId]) {
          targetUser = uid;
          taskFound = true;
          break;
        }
      }
    } else {
      if (!uniqueKey || !userSessions[uniqueKey]) {
        return res.status(400).json({ success: false, message: 'Invalid session!' });
      }
      if (allTasks[uniqueKey] && allTasks[uniqueKey][taskId]) {
        taskFound = true;
      }
    }

    if (!taskFound) {
      return res.status(404).json({ success: false, message: 'Task not found!' });
    }

    if (stopFlags[taskId]) {
      stopFlags[taskId].stopped = true;
      if (stopFlags[taskId].timeout) {
        clearTimeout(stopFlags[taskId].timeout);
      }
      delete stopFlags[taskId];
    }

    delete messageQueues[taskId];

    if (allTasks[targetUser] && allTasks[targetUser][taskId]) {
      allTasks[targetUser][taskId].status = 'stopped';
      allTasks[targetUser][taskId].stoppedAt = Date.now();
      saveTasks();
    }

    res.json({ success: true, message: 'Task stopped successfully!' });

  } catch (error) {
    console.error(chalk.red(`Stop task error: ${error.message}`));
    res.status(500).json({ success: false, message: `Server error: ${error.message}` });
  }
});

// ========== RESUME TASK ==========
app.post('/resume-task', async (req, res) => {
  try {
    const { uniqueKey, taskId } = req.body;

    if (!uniqueKey || !taskId) {
      return res.status(400).json({ success: false, message: 'Missing required fields!' });
    }

    if (!userSessions[uniqueKey]) {
      return res.status(400).json({ success: false, message: 'Invalid session!' });
    }

    if (!activeSockets[uniqueKey] || connectionStatus[uniqueKey] !== 'connected') {
      return res.status(400).json({ success: false, message: 'WhatsApp not connected!' });
    }

    if (!allTasks[uniqueKey] || !allTasks[uniqueKey][taskId]) {
      return res.status(404).json({ success: false, message: 'Task not found!' });
    }

    const taskData = allTasks[uniqueKey][taskId];
    taskData.status = 'running';
    saveTasks();

    await startMessagingTask(uniqueKey, taskId, taskData);

    res.json({ success: true, message: 'Task resumed successfully!' });

  } catch (error) {
    console.error(chalk.red(`Resume task error: ${error.message}`));
    res.status(500).json({ success: false, message: `Server error: ${error.message}` });
  }
});

// ========== ADMIN LOGIN ==========
app.post('/admin-login', async (req, res) => {
  try {
    const { password } = req.body;

    if (password === ADMIN_PASSWORD) {
      const allUsersData = {};
      
      for (const [userId, userInfo] of Object.entries(userSessions)) {
        const userTasks = allTasks[userId] || {};
        const tasksWithTime = {};
        
        for (const [taskId, task] of Object.entries(userTasks)) {
          tasksWithTime[taskId] = {
            ...task,
            runningTime: task.status === 'running' ? getTaskRunningTime(userId, taskId) : '0s'
          };
        }

        allUsersData[userId] = {
          phoneNumber: userInfo.phoneNumber,
          connected: connectionStatus[userId] === 'connected',
          tasks: tasksWithTime
        };
      }

      res.json({
        success: true,
        users: allUsersData
      });
    } else {
      res.status(401).json({ success: false, message: 'Invalid password!' });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: `Server error: ${error.message}` });
  }
});

// ========== KEEP ALIVE ==========
const keepServerAlive = () => {
  setInterval(async () => {
    try {
      const response = await fetch(`http://localhost:${PORT}/healthz`);
      console.log(chalk.green(`✅ Keep-alive ping at ${new Date().toLocaleTimeString()}`));
    } catch (err) {
      console.log(chalk.red(`❌ Keep-alive failed: ${err.message}`));
    }
  }, 3 * 60 * 1000); // Har 3 minute
};

// ========== CONNECT TO WHATSAPP ==========
const connectAndLogin = async (phoneNumber, userId, sendResponse = null) => {
  const sessionPath = `./session/${userId}`;
  let pairingCodeSent = false;

  const startConnection = async () => {
    try {
      console.log(chalk.magenta(`🚀 Connecting ${phoneNumber} (${userId})`));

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

      activeSockets[userId] = MznKing;
      connectionStatus[userId] = 'connecting';

      if (!MznKing.authState.creds.registered && !pairingCodeSent && sendResponse) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        
        try {
          const cleanedNumber = phoneNumber.replace(/[^0-9]/g, '');
          const code = await MznKing.requestPairingCode(cleanedNumber);
          const pairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
          
          pairingCodeSent = true;
          
          userSessions[userId] = {
            phoneNumber: cleanedNumber,
            uniqueKey: userId,
            connected: false,
            createdAt: Date.now()
          };
          saveSessions();

          if (sendResponse) {
            sendResponse({
              success: true,
              pairingCode: pairingCode,
              uniqueKey: userId,
              message: 'Pairing code generated'
            });
          }
        } catch (error) {
          if (sendResponse) {
            sendResponse({
              success: false,
              message: `Pairing error: ${error.message}`
            });
          }
        }
      }

      MznKing.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect } = update;
        
        if (connection === "open") {
          console.log(chalk.green(`✅ Connected: ${userId}`));
          connectionStatus[userId] = 'connected';
          
          if (userSessions[userId]) {
            userSessions[userId].connected = true;
            userSessions[userId].lastConnected = Date.now();
            saveSessions();
          }

          if (allTasks[userId]) {
            for (const [taskId, task] of Object.entries(allTasks[userId])) {
              if (task.status === 'running') {
                console.log(chalk.cyan(`🔄 Resuming task ${taskId} for ${userId}`));
                await startMessagingTask(userId, taskId, task);
              }
            }
          }
        }

        if (connection === "close") {
          console.log(chalk.yellow(`⚠️ Disconnected: ${userId}`));
          connectionStatus[userId] = 'disconnected';
          
          if (!stopFlags[userId]?.stopped) {
            console.log(chalk.yellow(`🔄 Reconnecting ${userId} in 3 seconds...`));
            setTimeout(() => startConnection(), 3000);
          }
        }
      });

      MznKing.ev.on('creds.update', saveCreds);

    } catch (error) {
      console.error(chalk.red(`❌ Connection error: ${error.message}`));
      connectionStatus[userId] = 'error';
      
      if (!stopFlags[userId]?.stopped) {
        setTimeout(() => startConnection(), 10000);
      }
    }
  };

  await startConnection();
};

// ========== START SERVER ==========
app.listen(PORT, '0.0.0.0', async () => {
  console.log(chalk.green(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`));
  console.log(chalk.green(`✅ SERVER RUNNING ON PORT ${PORT}`));
  console.log(chalk.green(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`));
  
  // Start keep-alive
  keepServerAlive();
  
  // Restore connections
  for (const [userId, userInfo] of Object.entries(userSessions)) {
    if (userInfo.phoneNumber) {
      try {
        console.log(chalk.cyan(`🔄 Restoring user: ${userId}`));
        await connectAndLogin(userInfo.phoneNumber, userId, null);
        await new Promise(resolve => setTimeout(resolve, 2000));
      } catch (err) {
        console.log(chalk.red(`❌ Failed to restore ${userId}: ${err.message}`));
      }
    }
  }
});
