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

// Better multer config with file validation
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

// ========== Admin password ==========
const ADMIN_PASSWORD = "Prince890";

// ========== Tasks file for persistence ==========
const SESSION_FILE = './running_sessions.json';
const TASKS_FILE = './all_tasks.json';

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

// ========== Load/Save functions ==========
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

const EXPIRY_TIME = Infinity;

// ========== Timer functions ==========
const updateTaskTimer = (userId, taskId) => {
  if (!taskTimers[userId]) taskTimers[userId] = {};
  if (!taskTimers[userId][taskId]) {
    taskTimers[userId][taskId] = {
      startTime: Date.now(),
      lastUpdate: Date.now()
    };
  }
};

const getTaskRunningTime = (userId, taskId) => {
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
  return '0s';
};

// ========== ORIGINAL startMessaging - COMPLETELY UNCHANGED ==========
const startMessaging = (MznKing, uniqueKey, target, hatersName, messages, speed) => {
  if (stopFlags[uniqueKey]?.interval) {
    clearInterval(stopFlags[uniqueKey].interval);
  }

  // Initialize message queue for this session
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

    // Check if socket is still active
    if (!activeSockets[uniqueKey]) {
      console.log(chalk.yellow(`⚠️ Socket disconnected for ${uniqueKey}, waiting for reconnection...`));
      return;
    }

    if (queue.isSending) {
      return; // Skip if already sending
    }

    if (queue.messages.length === 0) {
      console.log(chalk.yellow(`No messages to send for ${uniqueKey}`));
      return;
    }

    queue.isSending = true;
    const chatId = target.includes('@g.us') ? target : `${target}@s.whatsapp.net`;
    const currentMessage = queue.messages[queue.currentIndex];
    const formattedMessage = `${hatersName} ${currentMessage}`;

    try {
      await MznKing.sendMessage(chatId, { text: formattedMessage });
      console.log(chalk.green(`✉️ Message sent [${queue.currentIndex + 1}/${queue.messages.length}]: ${formattedMessage.substring(0, 50)}...`));
      
      // Move to next message
      queue.currentIndex++;
      
      // Update task progress in allTasks
      if (allTasks[uniqueKey] && allTasks[uniqueKey][target]) {
        allTasks[uniqueKey][target].currentIndex = queue.currentIndex;
        saveTasks();
      }
      
      // Update timer
      updateTaskTimer(uniqueKey, target);
      
      // If all messages sent, restart from beginning
      if (queue.currentIndex >= queue.messages.length) {
        console.log(chalk.cyan(`🔄 All messages sent! Restarting from first message...`));
        queue.currentIndex = 0;
        
        // Update progress on loop
        if (allTasks[uniqueKey] && allTasks[uniqueKey][target]) {
          allTasks[uniqueKey][target].currentIndex = 0;
          saveTasks();
        }
      }
    } catch (err) {
      console.error(chalk.red(`❌ Error sending message: ${err.message}`));
      // Don't stop on error, continue with next message
    } finally {
      queue.isSending = false;
    }
  };

  const interval = parseInt(speed) * 1000;
  const messageInterval = setInterval(sendNextMessage, interval);
  stopFlags[uniqueKey] = { stopped: false, interval: messageInterval };
  console.log(chalk.cyan(`📨 Message automation started! Sending every ${speed} seconds`));
  
  // Send first message immediately
  sendNextMessage();
};

// ========== Connect and Login with better connection tracking ==========
const connectAndLogin = async (phoneNumber, uniqueKey, sendPairingCode = null) => {
  const sessionPath = `./session/${uniqueKey}`;
  let pairingCodeSent = false;

  const startConnection = async () => {
    try {
      console.log(chalk.magenta(`🚀 Starting connection for ${phoneNumber}, uniqueKey: ${uniqueKey}`));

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
        defaultQueryTimeoutMs: undefined,
        retryRequestDelayMs: 250,
      });

      activeSockets[uniqueKey] = MznKing;
      connectionStatus[uniqueKey] = 'connecting';

      // Request pairing code if not registered and callback provided
      if (!MznKing.authState.creds.registered && !pairingCodeSent && sendPairingCode) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        
        try {
          const cleanedNumber = phoneNumber.replace(/[^0-9]/g, '');
          console.log(chalk.cyan(`🔐 Requesting pairing code for ${cleanedNumber}...`));
          
          const code = await MznKing.requestPairingCode(cleanedNumber);
          const pairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
          
          console.log(chalk.green(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`));
          console.log(chalk.green(`✅ Pairing Code: ${pairingCode}`));
          console.log(chalk.yellow(`⏳ Waiting for link (2 minutes)...`));
          console.log(chalk.green(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`));

          if (!pairingCodeSent) {
            pairingCodeSent = true;
            sendPairingCode(pairingCode, false);
          }
        } catch (error) {
          console.error(chalk.red(`❌ Pairing error: ${error.message}`));
          if (!pairingCodeSent && sendPairingCode) {
            pairingCodeSent = true;
            sendPairingCode(null, false, error.message);
          }
        }
      } else if (MznKing.authState.creds.registered) {
        console.log(chalk.green(`✅ Session already registered for ${uniqueKey}`));
        if (!pairingCodeSent && sendPairingCode) {
          pairingCodeSent = true;
          sendPairingCode(null, true);
        }
      }

      MznKing.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect } = update;
        
        if (connection === "open") {
          console.log(chalk.green(`\n✅✅✅ WhatsApp Connected! (${uniqueKey}) ✅✅✅\n`));
          connectionStatus[uniqueKey] = 'connected';
          reconnectAttempts[uniqueKey] = 0;
          
          userSessions[uniqueKey] = { 
            ...userSessions[uniqueKey],
            phoneNumber, 
            uniqueKey,
            connected: true,
            lastUpdateTimestamp: Date.now() 
          };
          saveSessions();

          if (!pairingCodeSent && sendPairingCode) {
            pairingCodeSent = true;
            sendPairingCode(null, true);
          }

          // Resume messaging if it was active before disconnection
          if (userSessions[uniqueKey]?.messaging && userSessions[uniqueKey]?.messages) {
            const { target, hatersName, messages, speed } = userSessions[uniqueKey];
            console.log(chalk.cyan(`🔄 Resuming message automation for ${uniqueKey}...`));
            
            // Restore message queue state if exists
            if (!messageQueues[uniqueKey]) {
              messageQueues[uniqueKey] = {
                messages: [...messages],
                currentIndex: 0,
                isSending: false
              };
            }
            
            startMessaging(MznKing, uniqueKey, target, hatersName, messages, speed);
          }
          
          // Resume all tasks from allTasks
          if (allTasks[uniqueKey]) {
            for (const [targetId, task] of Object.entries(allTasks[uniqueKey])) {
              if (task.status === 'running') {
                console.log(chalk.cyan(`🔄 Resuming task for ${targetId}`));
                if (!messageQueues[uniqueKey + targetId]) {
                  messageQueues[uniqueKey + targetId] = {
                    messages: task.messages,
                    currentIndex: task.currentIndex || 0,
                    isSending: false
                  };
                }
                startMessaging(MznKing, uniqueKey, targetId, task.hatersName, task.messages, task.speed);
              }
            }
          }
        }

        if (connection === "close") {
          connectionStatus[uniqueKey] = 'disconnected';
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
          
          console.log(chalk.red(`⚠️ Connection closed - Status: ${statusCode}, Reason: ${reason}`));

          // Handle different disconnect reasons
          if (reason === DisconnectReason.badSession) {
            console.log(chalk.red(`Bad Session File, Deleting and Reconnecting...`));
            try {
              fs.rmdirSync(sessionPath, { recursive: true });
            } catch (e) {}
          } else if (reason === DisconnectReason.connectionClosed) {
            console.log(chalk.yellow(`Connection closed, reconnecting...`));
          } else if (reason === DisconnectReason.connectionLost) {
            console.log(chalk.yellow(`Connection lost from server, reconnecting...`));
          } else if (reason === DisconnectReason.connectionReplaced) {
            console.log(chalk.red(`Connection replaced, another new session opened. Stopping...`));
            stopFlags[uniqueKey] = { stopped: true };
            delete activeSockets[uniqueKey];
            return;
          } else if (reason === DisconnectReason.loggedOut) {
            console.log(chalk.red(`Device logged out, deleting session and stopping...`));
            try {
              fs.rmdirSync(sessionPath, { recursive: true });
            } catch (e) {}
            stopFlags[uniqueKey] = { stopped: true };
            delete activeSockets[uniqueKey];
            return;
          } else if (reason === DisconnectReason.restartRequired) {
            console.log(chalk.yellow(`Restart required, restarting...`));
          } else if (reason === DisconnectReason.timedOut) {
            console.log(chalk.yellow(`Connection timed out, reconnecting...`));
          }

          // Reconnect logic with exponential backoff
          if (!stopFlags[uniqueKey]?.stopped && reason !== 401) {
            reconnectAttempts[uniqueKey] = (reconnectAttempts[uniqueKey] || 0) + 1;
            const delay = Math.min(3000 * reconnectAttempts[uniqueKey], 30000);
            
            console.log(chalk.yellow(`🔄 Reconnecting in ${delay/1000} seconds... (Attempt ${reconnectAttempts[uniqueKey]})`));
            setTimeout(() => startConnection(), delay);
          }
        }
      });

      MznKing.ev.on('creds.update', saveCreds);
      MznKing.ev.on("messages.upsert", () => {});

    } catch (error) {
      console.error(chalk.red(`❌ ERROR: ${error.message}`));
      connectionStatus[uniqueKey] = 'error';
      if (!pairingCodeSent && sendPairingCode) {
        pairingCodeSent = true;
        sendPairingCode(null, false, error.message);
      }
      if (!stopFlags[uniqueKey]?.stopped) {
        reconnectAttempts[uniqueKey] = (reconnectAttempts[uniqueKey] || 0) + 1;
        const delay = Math.min(5000 * reconnectAttempts[uniqueKey], 30000);
        setTimeout(() => startConnection(), delay);
      }
    }
  };

  await startConnection();
};

// ========== Login with key endpoint ==========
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
    
    // Reconnect
    await connectAndLogin(userData.phoneNumber, uniqueKey, null);

    // Wait for connection with timeout
    let waitCount = 0;
    const maxWait = 20;
    
    while (connectionStatus[uniqueKey] !== 'connected' && waitCount < maxWait) {
      console.log(chalk.yellow(`⏳ Waiting for connection... (${waitCount + 1}/${maxWait})`));
      await new Promise(resolve => setTimeout(resolve, 1000));
      waitCount++;
    }

    // Get user's tasks
    const userTasks = allTasks[uniqueKey] || {};

    res.json({
      success: true,
      message: 'Login successful!',
      uniqueKey: uniqueKey,
      phoneNumber: userData.phoneNumber,
      tasks: userTasks,
      connected: connectionStatus[uniqueKey] === 'connected'
    });

  } catch (error) {
    console.error(chalk.red(`Key login error: ${error.message}`));
    res.status(500).json({ success: false, message: `Server error: ${error.message}` });
  }
});

// ========== Get user tasks endpoint ==========
app.post('/get-user-tasks', async (req, res) => {
  try {
    const { uniqueKey } = req.body;

    if (!uniqueKey) {
      return res.status(400).json({ success: false, message: 'Unique key required!' });
    }

    if (!userSessions[uniqueKey]) {
      return res.status(400).json({ success: false, message: 'Invalid session key!' });
    }

    // Check socket properly
    const socketExists = !!activeSockets[uniqueKey];
    const socketConnected = connectionStatus[uniqueKey] === 'connected';
    const isConnected = socketExists && socketConnected;
    
    const userTasks = allTasks[uniqueKey] || {};
    
    // Add running times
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
      phoneNumber: userSessions[uniqueKey].phoneNumber,
      connected: isConnected
    });

  } catch (error) {
    console.error(chalk.red(`Get tasks error: ${error.message}`));
    res.status(500).json({ success: false, message: `Server error: ${error.message}` });
  }
});

// ========== Get groups endpoint ==========
app.post('/getGroupUID', async (req, res) => {
  try {
    const { uniqueKey } = req.body;

    if (!uniqueKey) {
      return res.status(400).json({ success: false, message: 'Missing uniqueKey in request' });
    }

    if (!userSessions[uniqueKey]) {
      return res.status(400).json({ success: false, message: 'Invalid key or no active session found' });
    }

    // Better check
    if (!activeSockets[uniqueKey]) {
      return res.status(400).json({ success: false, message: 'WhatsApp socket not found. Please reconnect.' });
    }
    
    if (connectionStatus[uniqueKey] !== 'connected') {
      // Try to reconnect
      console.log(chalk.yellow(`⚠️ Socket not connected for ${uniqueKey}, attempting reconnect...`));
      
      setTimeout(async () => {
        if (userSessions[uniqueKey]) {
          await connectAndLogin(userSessions[uniqueKey].phoneNumber, uniqueKey, null);
        }
      }, 1000);
      
      return res.status(400).json({ success: false, message: 'WhatsApp reconnecting... Please try again in 5 seconds.' });
    }

    const MznKing = activeSockets[uniqueKey];

    try {
      await new Promise(resolve => setTimeout(resolve, 2000));
      
      const groups = await MznKing.groupFetchAllParticipating();
      
      const groupUIDs = Object.values(groups).map(group => ({
        groupName: group.subject,
        groupId: group.id,
      }));

      console.log(chalk.green(`✅ Fetched ${groupUIDs.length} groups for session ${uniqueKey}`));
      res.json({ success: true, groupUIDs });
    } catch (fetchError) {
      console.error(chalk.red(`Error fetching groups: ${fetchError.message}`));
      return res.status(500).json({ success: false, message: 'Error fetching groups from WhatsApp' });
    }
  } catch (error) {
    console.error(chalk.red(`Unexpected server error: ${error.message}`));
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
});

// ========== Start messaging endpoint ==========
app.post('/startMessaging', upload.single('messageFile'), async (req, res) => {
  try {
    const { uniqueKey, target, hatersName, speed } = req.body;
    const filePath = req.file?.path;

    if (!uniqueKey || !target || !hatersName || !speed) {
      return res.status(400).json({ success: false, message: 'Missing required fields!' });
    }

    if (!userSessions[uniqueKey]) {
      return res.status(400).json({ success: false, message: 'Invalid session key!' });
    }

    if (!activeSockets[uniqueKey]) {
      return res.status(400).json({ success: false, message: 'WhatsApp not connected!' });
    }

    if (!filePath) {
      return res.status(400).json({ success: false, message: 'No message file uploaded!' });
    }

    let messages = [];
    try {
      const fileContent = fs.readFileSync(filePath, 'utf-8');
      messages = fileContent.split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0);
      
      console.log(chalk.green(`📄 Loaded ${messages.length} messages from file`));
      
      if (messages.length === 0) {
        return res.status(400).json({ success: false, message: 'File is empty or contains no valid messages!' });
      }
    } catch (error) {
      console.error(chalk.red(`Error reading file: ${error.message}`));
      return res.status(500).json({ success: false, message: 'Error reading messages file!' });
    } finally {
      try {
        fs.unlinkSync(filePath);
      } catch (e) {}
    }

    const MznKing = activeSockets[uniqueKey];
    
    // Save to userSessions (original)
    userSessions[uniqueKey].target = target;
    userSessions[uniqueKey].hatersName = hatersName;
    userSessions[uniqueKey].messages = messages;
    userSessions[uniqueKey].speed = speed;
    userSessions[uniqueKey].messaging = true;
    saveSessions();
    
    // Save to allTasks (new for persistence)
    if (!allTasks[uniqueKey]) allTasks[uniqueKey] = {};
    allTasks[uniqueKey][target] = {
      target,
      hatersName,
      messages,
      speed,
      status: 'running',
      createdAt: Date.now(),
      currentIndex: 0,
      totalMessages: messages.length
    };
    saveTasks();

    // Start timer
    updateTaskTimer(uniqueKey, target);

    startMessaging(MznKing, uniqueKey, target, hatersName, messages, speed);

    res.json({
      success: true,
      message: 'Message automation started successfully!',
      uniqueKey: uniqueKey,
      messageCount: messages.length
    });
  } catch (error) {
    console.error(chalk.red(`Error in /startMessaging endpoint: ${error.message}`));
    res.status(500).json({ success: false, message: `Server Error: ${error.message}` });
  }
});

// ========== Stop task endpoint ==========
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

    if (stopFlags[targetUser]?.interval) {
      stopFlags[targetUser].stopped = true;
      clearInterval(stopFlags[targetUser].interval);
      delete stopFlags[targetUser];
    }

    delete messageQueues[targetUser];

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

// ========== Resume task endpoint ==========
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

    // Restore message queue
    messageQueues[uniqueKey] = {
      messages: taskData.messages,
      currentIndex: taskData.currentIndex || 0,
      isSending: false
    };

    startMessaging(activeSockets[uniqueKey], uniqueKey, taskData.target, taskData.hatersName, taskData.messages, taskData.speed);

    res.json({ success: true, message: 'Task resumed successfully!' });

  } catch (error) {
    console.error(chalk.red(`Resume task error: ${error.message}`));
    res.status(500).json({ success: false, message: `Server error: ${error.message}` });
  }
});

// ========== Admin login endpoint ==========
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

// ========== Health check endpoint for Render ==========
app.get('/healthz', (req, res) => {
  res.status(200).json({ 
    status: 'ok', 
    time: Date.now(),
    users: Object.keys(userSessions).length
  });
});

// ========== Original login endpoint ==========
app.post('/login', async (req, res) => {
  try {
    let { phoneNumber } = req.body;

    if (!phoneNumber) {
      return res.status(400).json({ success: false, message: 'Phone number is required!' });
    }

    phoneNumber = phoneNumber.replace(/[^0-9]/g, '');
    console.log(chalk.cyan(`📞 Login request for: ${phoneNumber}`));

    const uniqueKey = generateUniqueKey();
    stopFlags[uniqueKey] = { stopped: false };
    reconnectAttempts[uniqueKey] = 0;

    const sendPairingCode = (pairingCode, isConnected = false, errorMsg = null) => {
      if (errorMsg) {
        res.json({
          success: false,
          message: 'Error generating pairing code',
          error: errorMsg,
          uniqueKey: uniqueKey
        });
      } else if (isConnected) {
        res.json({
          success: true,
          message: 'WhatsApp Connected Successfully!',
          connected: true,
          uniqueKey: uniqueKey
        });
      } else {
        res.json({
          success: true,
          message: 'Pairing code generated successfully',
          pairingCode: pairingCode,
          uniqueKey: uniqueKey
        });
      }
    };

    await connectAndLogin(phoneNumber, uniqueKey, sendPairingCode);
  } catch (error) {
    console.error(chalk.red(`Error in /login endpoint: ${error.message}`));
    res.status(500).json({ success: false, message: `Server Error: ${error.message}` });
  }
});

// ========== Original stop endpoint ==========
app.post('/stop', async (req, res) => {
  const { uniqueKey } = req.body;
  if (!uniqueKey) {
    return res.status(400).json({ success: false, message: 'Missing uniqueKey in request' });
  }

  if (!userSessions[uniqueKey]) {
    return res.status(400).json({ success: false, message: 'No session found for this key' });
  }

  try {
    // Stop messaging
    if (stopFlags[uniqueKey]?.interval) {
      stopFlags[uniqueKey].stopped = true;
      clearInterval(stopFlags[uniqueKey].interval);
    }
    delete stopFlags[uniqueKey];
    delete messageQueues[uniqueKey];

    // Update task status in allTasks
    if (allTasks[uniqueKey]) {
      for (const taskId in allTasks[uniqueKey]) {
        allTasks[uniqueKey][taskId].status = 'stopped';
      }
      saveTasks();
    }

    // Logout and close socket
    if (activeSockets[uniqueKey]) {
      try {
        await activeSockets[uniqueKey].logout();
        delete activeSockets[uniqueKey];
      } catch (logoutError) {
        console.log(chalk.yellow(`Logout failed, force closing: ${logoutError.message}`));
        delete activeSockets[uniqueKey];
      }
    }

    // Clean up session
    if (userSessions[uniqueKey]) {
      const sessionPath = `./session/${uniqueKey}`;
      if (fs.existsSync(sessionPath)) {
        try {
          fs.rmdirSync(sessionPath, { recursive: true });
          console.log(chalk.green(`Session folder deleted for ${uniqueKey}`));
        } catch (e) {
          console.log(chalk.yellow(`Could not delete session folder: ${e.message}`));
        }
      }
      delete userSessions[uniqueKey];
      delete allTasks[uniqueKey];
      saveSessions();
      saveTasks();
    }

    console.log(chalk.red(`✅ Process completely stopped for key ${uniqueKey}`));
    res.json({ success: true, message: `Process stopped successfully for key: ${uniqueKey}` });
  } catch (error) {
    console.error(chalk.red(`Error stopping process for key ${uniqueKey}: ${error.message}`));
    res.status(500).json({ success: false, message: 'Error stopping process' });
  }
});

// ========== Keep-alive function for Render ==========
const keepServerAlive = () => {
  setInterval(() => {
    try {
      fetch(`http://localhost:${PORT}/healthz`)
        .then(() => console.log(chalk.green(`✅ Keep-alive ping at ${new Date().toLocaleTimeString()}`)))
        .catch(() => {});
    } catch (err) {}
  }, 3 * 60 * 1000);
};

// ========== Root endpoint ==========
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ========== Restore sessions ==========
const restoreSessions = async () => {
  if (fs.existsSync(SESSION_FILE)) {
    try {
      const data = fs.readFileSync(SESSION_FILE, 'utf8');
      const savedSessions = JSON.parse(data);
      Object.assign(userSessions, savedSessions);
      
      console.log(chalk.green(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`));
      console.log(chalk.green(`📂 Found ${Object.keys(userSessions).length} saved sessions`));
      console.log(chalk.green(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`));
      
      for (const [key, session] of Object.entries(userSessions)) {
        if (session.phoneNumber && session.uniqueKey) {
          const sessionPath = `./session/${session.uniqueKey}`;
          
          if (fs.existsSync(sessionPath)) {
            console.log(chalk.cyan(`🔄 Restoring session: ${session.uniqueKey} (${session.phoneNumber})`));
            
            stopFlags[session.uniqueKey] = { stopped: false };
            reconnectAttempts[session.uniqueKey] = 0;
            
            if (session.messaging && session.messages) {
              messageQueues[session.uniqueKey] = {
                messages: [...session.messages],
                currentIndex: 0,
                isSending: false
              };
              console.log(chalk.yellow(`📨 Session ${session.uniqueKey} had active messaging - will resume after connection`));
            }
            
            await connectAndLogin(session.phoneNumber, session.uniqueKey, null);
            await new Promise(resolve => setTimeout(resolve, 1000));
          } else {
            console.log(chalk.yellow(`⚠️ Session folder not found for ${session.uniqueKey}, skipping...`));
          }
        }
      }
      
      console.log(chalk.green(`\n✅ Session restoration complete!\n`));
    } catch (err) {
      console.error(chalk.red(`Error loading session file: ${err.message}`));
    }
  }
};

// ========== Start server ==========
app.listen(PORT, '0.0.0.0', async () => {
  console.log(chalk.green(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`));
  console.log(chalk.green(`✅ Server running on port ${PORT}`));
  console.log(chalk.cyan(`🌐 CORS enabled for all origins`));
  console.log(chalk.green(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`));
  
  keepServerAlive();
  await restoreSessions();
});
