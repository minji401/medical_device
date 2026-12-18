const nodemailer = require("nodemailer");

const PASSWORD_RULE = "영문, 숫자, 특수문자를 포함하여 8~16자로 입력해 주세요.";

function passwordChecks(password) {
  const value = String(password || "");
  return {
    len: value.length >= 8 && value.length <= 16,
    letter: /[A-Za-z]/.test(value),
    digit: /\d/.test(value),
    special: /[!@#$%^&*(),.?":{}|<>]/.test(value)
  };
}

function passwordError(password) {
  const checks = passwordChecks(password);
  if (!checks.len || !checks.letter || !checks.digit || !checks.special) return PASSWORD_RULE;
  return "";
}

function mailConfigured() {
  return Boolean(process.env.EMAIL_HOST && process.env.EMAIL_HOST_USER && process.env.EMAIL_HOST_PASSWORD);
}

async function sendResetMail(to, link, siteName) {
  const port = Number(process.env.EMAIL_PORT || 587);
  const transporter = nodemailer.createTransport({
    host: process.env.EMAIL_HOST,
    port,
    secure: port === 465,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 10000,
    auth: {
      user: process.env.EMAIL_HOST_USER,
      pass: process.env.EMAIL_HOST_PASSWORD
    }
  });
  const sender = process.env.EMAIL_FROM || process.env.EMAIL_HOST_USER;
  const supportPhone = process.env.SUPPORT_PHONE || "054-334-9986";
  await transporter.sendMail({
    from: siteName + " <" + sender + ">",
    to,
    subject: "[" + siteName + "] 비밀번호 재설정 안내",
    text: "안녕하세요, " + siteName + "입니다.\n\n"
      + "아래 주소에서 새 비밀번호를 설정해 주세요. 이 링크는 30분 뒤에 만료됩니다.\n\n"
      + link
      + "\n\n본인이 요청하지 않았다면 이 메일을 무시하세요.\n"
      + "발신: " + siteName + " (고객센터: " + supportPhone + ")\n"
      + "※ 본 메일은 비밀번호 재설정 요청에 따른 안내 전용(발신전용) 메일입니다."
  });
}

module.exports = { PASSWORD_RULE, passwordError, passwordChecks, mailConfigured, sendResetMail };
