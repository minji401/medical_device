const crypto = require("crypto");
const multer = require("multer");

const ALLOWED = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };

function detectImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return "";
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return "";
}

const uploadImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter(_req, file, cb) {
    if (ALLOWED[file.mimetype]) return cb(null, true);
    const err = new Error("이미지(jpg, png, webp)만 올릴 수 있습니다.");
    err.status = 400;
    cb(err);
  }
}).single("image");

// 상품 사진은 서버 폴더가 아니라 데이터베이스에 저장한다.
// (Render는 배포하거나 서버가 다시 켜질 때 서버 폴더의 파일을 지우기 때문)
// 형식 검사는 바로(동기로) 하고, 저장은 Promise로 돌려준다.
function saveProductImage(file) {
  if (!file || !file.buffer) {
    const err = new Error("파일을 선택해 주세요.");
    err.status = 400;
    throw err;
  }
  if (file.buffer.length > 5 * 1024 * 1024) {
    const err = new Error("파일은 5MB 이하만 올릴 수 있습니다.");
    err.status = 400;
    throw err;
  }
  const detectedMime = detectImageMime(file.buffer);
  const ext = ALLOWED[detectedMime];
  if (!ext || (file.mimetype && ALLOWED[file.mimetype] && file.mimetype !== detectedMime)) {
    const err = new Error("유효한 이미지(jpg, png, webp) 파일만 올릴 수 있습니다.");
    err.status = 400;
    throw err;
  }
  const name = Date.now() + "-" + crypto.randomBytes(6).toString("hex") + ext;
  const db = require("./db");
  return db.saveProductImage(name, detectedMime, file.buffer).then(() => "/uploads/products/" + name);
}

module.exports = { uploadImage, saveProductImage, detectImageMime };
