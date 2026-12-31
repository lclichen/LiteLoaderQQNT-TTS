// 运行在 Electron 主进程 下的插件入口
const { ipcMain } = require("electron");
const fs = require("fs");
const os = require('os');
const path = require("path");
const util = require('util');
const childProcess = require("child_process");
const exec = util.promisify(childProcess.exec);
const execFile = util.promisify(childProcess.execFile);
// 防止 silk-wasm 内置 Emscripten 脚本注册 process.on("uncaughtException") 导致其他插件异常带崩 QQ
const _origProcessOn = process.on.bind(process);
let encode, getDuration;
try {
    process.on = function (ev, fn) {
        if (ev === "uncaughtException") return process;
        return _origProcessOn(ev, fn);
    };
    ({ encode, getDuration } = require("../silk-wasm"));
} finally {
    process.on = _origProcessOn;
}
const crypto = require("crypto");

const logger = {
    info: function (...args) {
        console.log(`[Text_to_speech]`, ...args);
    },
    warn: function (...args) {
        console.warn(`[Text_to_speech]`, ...args);
    },
    error: function (...args) {
        console.error(`[Text_to_speech]`, ...args);
        // alert(`[Text_to_speech]` + args.join(" "));
    }
};

function resolveBinary(binName) {
    if (os.platform() === "darwin") {
        const candidates = [
            path.join(os.homedir(), ".local", "bin", binName),
            path.join("/opt/homebrew/bin", binName),
            path.join("/usr/local/bin", binName),
            path.join("/usr/bin", binName),
        ];
        for (const p of candidates) {
            try {
                fs.accessSync(p, fs.constants.X_OK);
                return p;
            } catch {}
        }
    }
    return binName;
}

function buildExecEnv() {
    if (os.platform() !== "darwin") return process.env;
    const extra = [path.join(os.homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
    const current = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
    return { ...process.env, PATH: Array.from(new Set([...extra, ...current])).join(path.delimiter) };
}

async function convertToWAV(file, fileOutput) {
    try {
        const env = buildExecEnv();
        const ffmpegBin = resolveBinary("ffmpeg");
        const ffprobeBin = resolveBinary("ffprobe");
        var { stderr } = await execFile(
            ffmpegBin,
            ["-y", "-i", file, "-acodec", "pcm_s16le", "-f", "s16le", "-ac", "1", "-ar", "24000", `${fileOutput}.wav`, "-loglevel", "error"],
            { env }
        );
        if (stderr) {
            return `An error occurred while converting ${file} to .wav. Details: ${stderr}`;
        }
        var { stdout, stderr } = await execFile(
            ffprobeBin,
            ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate", "-of", "default=noprint_wrappers=1:nokey=1", file],
            { env }
        );
        if (stderr) {
            return `An error occurred while obtaining the sample rate. Details: ${stderr}`;
        }
    } catch (error) {
        return `An unknown error occurred. Details: ${error}`;
    }
}

const simpleFile = path.join(LiteLoader.plugins["text_to_speech"].path.plugin, "config", "config.json");
const dataPath = LiteLoader.plugins["text_to_speech"].path.data;
const pttPath = path.join(dataPath, "ptt");
const configFile = path.join(LiteLoader.plugins["text_to_speech"].path.data, "config.json");
const optionsListFile = path.join(LiteLoader.plugins["text_to_speech"].path.data, "options_list.json")
const subConfigFolderPath = path.join(LiteLoader.plugins["text_to_speech"].path.data, "subconfigs");
const simpleSubFile = path.join(LiteLoader.plugins["text_to_speech"].path.plugin, "config", "subconfig.json");

module.exports.onBrowserWindowCreated = (window) => {
    // 创建数据文件夹
    if (!fs.existsSync(dataPath)) {
        fs.mkdirSync(dataPath, { recursive: true });
    }
    // 在数据文件夹中创建语音临时文件目录
    if (!fs.existsSync(pttPath)) {
        fs.mkdirSync(pttPath, { recursive: true });
    }
    if (!fs.existsSync(subConfigFolderPath)) {
        fs.mkdirSync(subConfigFolderPath, { recursive: true });
        // 在数据文件夹中创建配置文件
        // 全新安装，直接复制模板到数据目录
        if (!fs.existsSync(configFile)) {
            fs.copyFileSync(simpleFile, configFile);
            fs.copyFileSync(simpleSubFile, path.join(subConfigFolderPath, "default.json"));
        }
        // 升级安装，将数据目录中的旧配置文件备份后创建新配置文件
        else {
            let oldOptions = JSON.parse(fs.readFileSync(configFile, "utf-8"));
            fs.copyFileSync(configFile, path.join(LiteLoader.plugins["text_to_speech"].path.data, "config_backup.json"));
            let defaultOptions = {
                "host": oldOptions.host,
                "host_type": oldOptions.host_type,
                "http_type": "get",
                "params": oldOptions.default_params[oldOptions.host_type],
            }
            fs.writeFileSync(path.join(subConfigFolderPath, "default.json"), JSON.stringify(defaultOptions, null, 2));
            fs.copyFileSync(simpleFile, configFile);
        }
    }
    // 读取子配置文件夹下的可用配置文件，生成可用配置列表
    let mainOptions = JSON.parse(fs.readFileSync(configFile, "utf-8"));
    try {
        // 同步读取文件夹中的所有文件
        const files = fs.readdirSync(subConfigFolderPath, { withFileTypes: true });
        // 过滤出.json文件，并生成不含扩展名的文件名列表
        const jsonFilesNames = files
            .filter(file => path.extname(file.name) === '.json')
            .map(file => path.basename(file.name, '.json'));
        mainOptions.availableOptions = jsonFilesNames;
        fs.writeFileSync(configFile, JSON.stringify(mainOptions, null, 2), "utf-8");
    } catch (err) {
        logger.error('无法读取文件夹:', err);
    }
};

async function openFileManager(path) {
    let command;
    switch (os.platform()) {
        case 'win32':
            command = `start "" "${path}"`;
            break;
        case 'darwin':
            command = `open "${path}"`;
            break;
        case 'linux':
            command = `xdg-open "${path}"`;
            break;
        default:
            throw new Error('Unsupported platform:', os.platform());
    }

    try {
        const { stdout, stderr } = await exec(command);
        logger.info('File manager opened successfully.');
        if (stderr) {
            logger.error('Stderr:', stderr);
        }
    } catch (error) {
        logger.error('Error:', error);
    }
}

function getFileHeader(filePath) {
    // 定义要读取的字节数
    const bytesToRead = 7;
    try {
        const buffer = fs.readFileSync(filePath, {
            encoding: null,
            flag: "r",
            length: bytesToRead,
        });

        const fileHeader = buffer.toString("hex", 0, bytesToRead);
        return fileHeader;
    } catch (err) {
        logger.error("读取文件错误:", err);
        return;
    }
}

ipcMain.handle("LiteLoader.text_to_speech.getSilk", async (event, filePath) => {
    try {
        const fileName = `${path.basename(filePath)}.silk`;
        const pcm = fs.readFileSync(filePath);
        const hash = crypto.createHash('md5')
        if (getFileHeader(filePath) !== "02232153494c4b") {
            const silk = await encode(pcm, 24000);
            fs.writeFileSync(`${pttPath}/${fileName}`, silk.data);
            const fileBuffer = fs.readFileSync(`${pttPath}/${fileName}`)
            hash.update(fileBuffer)
            const fileMd5 = hash.digest('hex')
            // 编码完成后清理 dataPath 内的临时中间 .wav 文件，避免长期堆积
            if (path.extname(filePath).toLowerCase() === ".wav" && path.resolve(filePath).startsWith(path.resolve(dataPath) + path.sep)) {
                try { fs.unlinkSync(filePath); } catch {}
            }
            return {
                path: `${pttPath}/${fileName}`,
                duration: silk.duration,
                fileMd5: fileMd5,
            };
        } else {
            const duration = getDuration(pcm);
            const fileBuffer = fs.readFileSync(filePath)
            hash.update(fileBuffer)
            const fileMd5 = hash.digest('hex')
            return {
                path: filePath,
                duration: duration,
                fileMd5: fileMd5,
            };
        }
    } catch (error) {
        logger.error(error);
        return { res: "error", msg: error };
    }
});

ipcMain.handle(
    // 打开配置文件所在文件夹/打开配置文件
    "LiteLoader.text_to_speech.openFileManager",
    async (event, path) => {
        try {
            await openFileManager(path);
        } catch (error) {
            logger.error(error);
        }
    }
);

ipcMain.handle(
    "LiteLoader.text_to_speech.getLocalSubOptionsList",
    async (event) => {
        // 读取子配置文件夹下的可用配置文件，生成可用配置列表
        // 同步读取文件夹中的所有文件
        const files = fs.readdirSync(subConfigFolderPath, { withFileTypes: true });
        // 过滤出.json文件，并生成不含扩展名的文件名列表
        const jsonFilesNames = files
            .filter(file => path.extname(file.name) === '.json')
            .map(file => path.basename(file.name, '.json'));
        return jsonFilesNames;
    }
);

ipcMain.handle(
    // 保存渲染进程获取的数据到数据目录下
    'LiteLoader.text_to_speech.saveFile',
    async (event, fileName, fileData) => {
        try {
            const filePath = path.join(dataPath, fileName);
            const bufferData = Buffer.from(fileData);
            fs.writeFileSync(filePath, bufferData);
            const ext = path.extname(filePath);
            if (![".silk"].includes(ext)) {
                let error = await convertToWAV(filePath, filePath)
                if (error) {
                    logger.error(error);
                    return { res: "error", msg: error };
                }
                return { res: "success", file: `${filePath}.wav`, origin: filePath };
            }
            else {
                return { res: "success", file: filePath, origin: filePath };
            }
        } catch (error) {
            logger.error(error);
            return { res: "error", msg: error };
        }
    }
);

ipcMain.handle(
    'LiteLoader.text_to_speech.readAudioAsBase64',
    async (event, filePath) => {
        try {
            const data = await fs.promises.readFile(filePath);
            const base64 = data.toString('base64');
            let mimeType;
            if (path.extname(filePath) === '.wav') {
                mimeType = 'audio/wav'; // 根据文件类型判断
            } else if (path.extname(filePath) === '.ogg') {
                mimeType = 'audio/ogg'; // 根据文件类型判断
            } else {
                mimeType = 'audio/mpeg'; // 默认二进制流
            }
            return `data:${mimeType};base64,${base64}`;
        } catch (err) {
            console.error(err);
            return null;
        }
    }
);

ipcMain.handle(
    // 转换本地文件格式并保存到数据目录下
    'LiteLoader.text_to_speech.convertAndSaveFile',
    async (event, filePath) => {
        try {
            const fileName = path.basename(filePath);
            const fileNewPath = path.join(dataPath, fileName);
            const ext = path.extname(filePath);
            if (![".silk"].includes(ext)) {
                let error = await convertToWAV(filePath, fileNewPath)
                if (error) {
                    logger.error(error);
                    return { res: "error", msg: error };
                }
                return { res: "success", file: `${fileNewPath}.wav`, origin: filePath };
            }
            else {
                fs.copyFileSync(filePath, fileNewPath);
                return { res: "success", file: filePath, origin: filePath };
            }
        } catch (error) {
            logger.error(error);
            return { res: "error", msg: error };
        }
    }
);

function extractValidFilenamePart(inputString) {
    // 定义不能用于文件名的字符
    const invalidChars = /[<>:"/\\|?*\x00-\x1F]/g;
    // 替换掉无效字符
    const validPart = inputString.replace(invalidChars, '_');
    return validPart.trim();
}

async function loadConfigFromWeb(url) {
    try {
        const response = await fetch(url);
        const data = await response.json();
        return data;
    } catch (error) {
        console.error(`Failed to load config from ${url}:`, error);
        return null;
    }
}

/**
 * 检查目录是否存在后复制文件
 */
async function copyFileWithDirCheck(oldPath, newPath) {
    // 获取目标文件路径中的目录部分
    const dir = path.dirname(newPath)
    try {
        // 尝试获取目录信息，如果目录不存在会抛出错误
        await fs.promises.access(dir, fs.constants.F_OK)
    } catch (error) {
        // 如果目录不存在，就创建它
        await fs.promises.mkdir(dir, { recursive: true })
    }
    // 目录存在或者已经成功创建后，执行文件复制操作
    await fs.promises.copyFile(oldPath, newPath)
}

ipcMain.handle('LiteLoader.text_to_speech.getPttFileInfo', async (event, filePath) => {
    try {
        const hash = crypto.createHash('md5')
        const fileBuffer = fs.readFileSync(filePath)
        hash.update(fileBuffer)
        const fileMd5 = hash.digest('hex')
        const fileSize = (await fs.promises.stat(filePath)).size
        return {
            fileMd5,
            fileSize
        }
    } catch (error) {
        return {
            error: `An unknown error occurred. Details: ${error.message}`
        };
    }
});

ipcMain.handle('LiteLoader.text_to_speech.copyFileToCache', async (event, oldPath, newPath) => {
    try {
        await copyFileWithDirCheck(oldPath, newPath)
        return { res: "success", path: newPath };
    } catch (error) {
        logger.error(error);
        return { res: "error", msg: error };
    }
});

function updateSubConfig(subConfigName, newConfig) {
    const subConfigPath = path.join(subConfigFolderPath, `${extractValidFilenamePart(subConfigName)}.json`);
    fs.writeFileSync(subConfigPath, JSON.stringify(newConfig, null, 2));
}

ipcMain.handle("LiteLoader.text_to_speech.getSubOptions", async (event, subConfigName) => {
    const subConfigPath = path.join(subConfigFolderPath, `${extractValidFilenamePart(subConfigName)}.json`);
    const subOptions = fs.readFileSync(subConfigPath, "utf-8");
    return JSON.parse(subOptions);
});

ipcMain.handle("LiteLoader.text_to_speech.setSubOptions", async (event, subConfigName, newConfig) => {
    const subConfigPath = path.join(subConfigFolderPath, `${extractValidFilenamePart(subConfigName)}.json`);
    fs.writeFileSync(subConfigPath, JSON.stringify(newConfig, null, 2));
});

ipcMain.handle("LiteLoader.text_to_speech.getSubOptionsList", async (event, force_refresh) => {
    if (force_refresh || !fs.existsSync(optionsListFile)) {
        const optionsList = await loadConfigFromWeb('https://tts.marblue.cn/options/options_list.json');
        fs.writeFileSync(optionsListFile, JSON.stringify(optionsList, null, 2));
        return optionsList;
    } else {
        const optionsList = fs.readFileSync(optionsListFile, "utf-8");
        return JSON.parse(optionsList);
    }
});

ipcMain.handle("LiteLoader.text_to_speech.fetchSubOptions", async (event, subConfigName, url) => {
    if (fs.existsSync(`${extractValidFilenamePart(subConfigName)}.json`)) {
        const subOptions = fs.readFileSync(subConfigName, "utf-8");
        return JSON.parse(subOptions);
    } else {
        const newConfig = await loadConfigFromWeb(url);
        if (newConfig) {
            const subConfigPath = path.join(subConfigFolderPath, `${extractValidFilenamePart(subConfigName)}.json`);
            fs.writeFileSync(subConfigPath, JSON.stringify(newConfig, null, 2));
        } else {
            console.error(`Failed to update subConfig ${subConfigName} due to failed fetching.`);
        }
        return newConfig;
    }
});

ipcMain.handle("LiteLoader.text_to_speech.renameSubOptions", async (_, oldName, newName) => {
    const oldPath = path.join(subConfigFolderPath, `${extractValidFilenamePart(oldName)}.json`);
    const newPath = path.join(subConfigFolderPath, `${extractValidFilenamePart(newName)}.json`);
    fs.renameSync(oldPath, newPath);
});

// 返回窗口id
ipcMain.on("LiteLoader.text_to_speech.getWebContentId", (event) => {
    logger.info("获取窗口id", event.sender.id.toString());
    event.returnValue = event.sender.id.toString();
});