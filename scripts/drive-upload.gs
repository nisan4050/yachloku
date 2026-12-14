// Google Apps Script that receives each new APK from GitHub Actions and saves it to Google Drive.
// Setup (once): script.google.com → New project → paste this file → set SECRET →
// Deploy → New deployment → Web app (Execute as: Me, Who has access: Anyone) → copy the URL.
// GitHub secrets: DRIVE_UPLOAD_URL = that URL, DRIVE_UPLOAD_KEY = the same SECRET.

const SECRET = 'כתבו-כאן-סיסמה-ארוכה';
const FOLDER_NAME = 'יחלוקו APK';

function doPost(e) {
  const body = JSON.parse(e.postData.contents);
  if (body.key !== SECRET) return ContentService.createTextOutput('forbidden');

  const folders = DriveApp.getFoldersByName(FOLDER_NAME);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(FOLDER_NAME);
  const bytes = Utilities.base64Decode(body.data);
  const type = 'application/vnd.android.package-archive';

  // One file per version, e.g. yachloku-1.0.70.apk
  folder.createFile(Utilities.newBlob(bytes, type, body.name));

  // yachloku-latest.apk is always the newest one
  const old = folder.getFilesByName('yachloku-latest.apk');
  while (old.hasNext()) old.next().setTrashed(true);
  folder.createFile(Utilities.newBlob(bytes, type, 'yachloku-latest.apk'));

  return ContentService.createTextOutput('ok ' + body.name);
}
