import { escapeAuthHtml } from '../authPage.js';

const SUBJECT = 'Sign in to DollhouseMCP';
const INTRO = 'You requested a sign-in link for DollhouseMCP.';
const EXPIRY = 'This link expires in 15 minutes.';
const SECURITY_NOTE = "If you didn't request this sign-in link, you can safely ignore this email.";
const FOOTER = 'DollhouseMCP · dollhousemcp.com';

export function renderMagicLinkEmail(verifyUrl: string): { subject: string; text: string; html: string } {
  const href = escapeAuthHtml(verifyUrl);
  const text = [
    INTRO,
    `To continue, open this link in the browser where you requested it:\n${verifyUrl}`,
    EXPIRY,
    SECURITY_NOTE,
    FOOTER,
  ].join('\n\n');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${SUBJECT}</title>
</head>
<body style="margin:0;background-color:#eef4ff;color:#18243a;font-family:Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;background-color:#eef4ff">
  <tr><td align="center" style="padding:28px 14px">
    <!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;background-color:#ffffff;color:#18243a;border:1px solid #c8d5e9;border-radius:16px;overflow:hidden">
      <tr><td height="4" bgcolor="#f97316" style="height:4px;background-color:#f97316;font-size:1px;line-height:4px;mso-line-height-rule:exactly">&nbsp;</td></tr>
      <tr><td style="padding:21px 24px;background-color:#18243a;color:#ffffff;font-size:20px;font-weight:bold">DollhouseMCP</td></tr>
      <tr><td style="padding:28px 24px;font-size:16px;line-height:1.6">
        <h1 style="margin:0 0 14px;color:#0a1020;font-size:25px;line-height:1.2">${SUBJECT}</h1>
        <p style="margin:0 0 18px">${INTRO} Open it in the browser where you requested it.</p>
        <table role="presentation" cellpadding="0" cellspacing="0">
          <tr><td bgcolor="#1e40af" style="background-color:#1e40af;border-radius:8px;mso-padding-alt:12px 20px">
            <a href="${href}" style="display:inline-block;padding:12px 20px;background-color:#1e40af;color:#ffffff;border-radius:8px;font-weight:bold;text-decoration:none;mso-padding-alt:0">${SUBJECT}</a>
          </td></tr>
        </table>
        <p style="margin:18px 0 0;color:#324563">${EXPIRY}</p>
      </td></tr>
      <tr><td style="padding:18px 24px;border-top:1px solid #c8d5e9;background-color:#f8fbff;color:#324563;border-radius:0 0 15px 15px;font-size:14px;line-height:1.55">
        <p style="margin:0 0 8px">${SECURITY_NOTE}</p>
        <p style="margin:0;font-weight:bold">${FOOTER}</p>
      </td></tr>
    </table>
    <!--[if mso]></td></tr></table><![endif]-->
  </td></tr>
</table>
</body>
</html>`;
  return { subject: SUBJECT, text, html };
}
