/**
 * ==============================================================================
 * SMO-STAFF ACTIVITY REGISTRATION & GOOGLE DRIVE BACKUP BACKEND (Code.gs)
 * ==============================================================================
 * Google Apps Script Backend for Google Sheets Database & Drive Auto-Backup Service
 * 
 * Auto-creates dedicated organized folder path in Google Drive:
 * Google Drive > SMOIS-WEB > KKU_FIS_StudentUnion_Backup
 * 
 * Generates exact files as required:
 * 1. latest_system_state.json (Overwritten with latest snapshot)
 * 2. backup_state_YYYY-MM-DD_HH-mm-ss.json (Historical timestamped backups)
 * 
 * Includes Concurrency LockService & Anti-Duplication Protection for Multi-User Access
 * 
 * Supported Sheets:
 * - Activities
 * - Registrations
 * - StaffUsers
 * - AdminUsers
 * - Backups
 */

const CONFIG = {
  PARENT_FOLDER_NAME: 'SMOIS-WEB',                     // โฟลเดอร์หลักใน Google Drive
  SUB_FOLDER_NAME: 'KKU_FIS_StudentUnion_Backup',     // โฟลเดอร์ย่อยสำหรับเก็บไฟล์สำรองข้อมูล
  DRIVE_FOLDER_ID: '',                                 // ปล่อยว่างไว้เพื่อให้ระบบสร้างโฟลเดอร์ให้อัตโนมัติ
  SHEET_ACTIVITIES: 'Activities',
  SHEET_REGISTRATIONS: 'Registrations',
  SHEET_STAFF: 'StaffUsers',
  SHEET_ADMIN: 'AdminUsers',
  SHEET_BACKUPS: 'Backups'
};

const ACT_HEADERS = ['ID', 'Title', 'Category', 'Description', 'Date', 'Time', 'Location', 'MaxQuota', 'RegisteredCount', 'Hours', 'Status', 'Banner'];
const REG_HEADERS = ['RegID', 'Timestamp', 'StaffID', 'StaffName', 'Major', 'Department', 'Position', 'ActivityID', 'ActivityTitle', 'BaseHours', 'EarnedHours', 'Status', 'CheckInTime', 'Phone'];

/**
 * --- AUTOMATED TIME-DRIVEN TRIGGER SETUP ---
 * เรียกใช้งานฟังก์ชันนี้ 1 ครั้งใน Apps Script Editor เพื่อตั้งค่าสำรองข้อมูลเข้า Google Drive อัตโนมัติทุกวัน
 */
function setupAutomatedDailyDriveBackupTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(t => {
    if (t.getHandlerFunction() === 'performGoogleDriveBackup') {
      ScriptApp.deleteTrigger(t);
    }
  });

  ScriptApp.newTrigger('performGoogleDriveBackup')
    .timeBased()
    .everyDays(1)
    .atHour(1)
    .create();

  Logger.log('ตั้งค่าสำรองข้อมูลอัตโนมัติเข้า Google Drive สำเร็จแล้ว (รันทุกวัน เวลา 01:00 น.)');
}

/**
 * --- GET API ENDPOINTS (READS & FALLBACK MUTATIONS WITH CONCURRENCY LOCK) ---
 */
function doGet(e) {
  const action = e && e.parameter ? e.parameter.action : 'getActivities';
  let responseData = { status: 'error', message: 'Invalid Action' };

  // Unified Ultra-Fast Read Endpoint (Batch processes all 5 tables in 1 memory pass)
  if (action === 'getAllData' || !action) {
    return ContentService.createTextOutput(JSON.stringify({ status: 'success', data: getAllDataFast() }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  // Individual Read Endpoints
  if (action === 'getActivities') {
    return ContentService.createTextOutput(JSON.stringify({ status: 'success', data: getActivitiesData() }))
      .setMimeType(ContentService.MimeType.JSON);
  } else if (action === 'getRegistrations') {
    const actId = e.parameter.activityId || '';
    const regs = actId ? getRegistrationsByActivityId(actId).registrations : getRegistrationsData();
    return ContentService.createTextOutput(JSON.stringify({ status: 'success', data: regs }))
      .setMimeType(ContentService.MimeType.JSON);
  } else if (action === 'getActivityRegistrations' || action === 'getActivitySheet') {
    const actId = e.parameter.activityId || e.parameter.id || '';
    const sheetPayload = getRegistrationsByActivityId(actId);
    return ContentService.createTextOutput(JSON.stringify({
      status: 'success',
      activityId: actId,
      sheetName: sheetPayload.sheetName,
      data: sheetPayload.registrations
    })).setMimeType(ContentService.MimeType.JSON);
  } else if (action === 'getStaffUsers') {
    return ContentService.createTextOutput(JSON.stringify({ status: 'success', data: getStaffUsersData() }))
      .setMimeType(ContentService.MimeType.JSON);
  } else if (action === 'getAdminUsers') {
    return ContentService.createTextOutput(JSON.stringify({ status: 'success', data: getAdminUsersData() }))
      .setMimeType(ContentService.MimeType.JSON);
  } else if (action === 'getBackups') {
    return ContentService.createTextOutput(JSON.stringify({ status: 'success', data: getBackupsData() }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  // Mutation operations require Concurrency LockService
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(25000); // Wait up to 25 seconds for concurrent requests
  } catch (lockErr) {
    return ContentService.createTextOutput(JSON.stringify({ status: 'error', message: 'ระบบกำลังประมวลผลคำสั่งอื่นอยู่ กรุณาลองใหม่อีกครั้ง' }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  try {
    if (action === 'registerStaff') {
      const regData = {
        regId: e.parameter.regId || ('REG-' + Date.now()),
        timestamp: e.parameter.timestamp || Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss'),
        staffId: e.parameter.staffId || '',
        staffName: e.parameter.staffName || '',
        major: e.parameter.major || '',
        department: e.parameter.department || '',
        position: e.parameter.position || '',
        activityId: e.parameter.activityId || '',
        activityTitle: e.parameter.activityTitle || '',
        baseHours: Number(e.parameter.baseHours || 3),
        phone: e.parameter.phone || ''
      };
      const result = saveRegistration(regData);
      responseData = { status: 'success', result: result };
    } else if (action === 'approveHours') {
      const regId = e.parameter.regId;
      const checkInTime = e.parameter.checkInTime || Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
      const result = approveHoursRecord(regId, checkInTime, e.parameter);
      responseData = { status: 'success', result: result };
    } else if (action === 'bulkApproveHours') {
      const regIds = (e.parameter.regIds || '').split(',').map(s => s.trim()).filter(Boolean);
      const result = bulkApproveHoursRecord(regIds, e.parameter.checkInTime);
      responseData = { status: 'success', result: result };
    } else if (action === 'unapproveHours') {
      const regId = e.parameter.regId;
      const result = unapproveHoursRecord(regId, e.parameter);
      responseData = { status: 'success', result: result };
    } else if (action === 'rejectHours') {
      const regId = e.parameter.regId;
      const result = rejectHoursRecord(regId, e.parameter);
      responseData = { status: 'success', result: result };
    } else if (action === 'bulkRejectHours') {
      const regIds = (e.parameter.regIds || '').split(',').map(s => s.trim()).filter(Boolean);
      const result = bulkRejectHoursRecord(regIds);
      responseData = { status: 'success', result: result };
    } else if (action === 'deleteRegistration') {
      const regId = e.parameter.regId;
      const result = deleteRegistrationRecord(regId);
      responseData = { status: 'success', result: result };
    } else if (action === 'bulkDeleteRegistrations') {
      const regIds = (e.parameter.regIds || '').split(',').map(s => s.trim()).filter(Boolean);
      const result = bulkDeleteRegistrationsRecord(regIds);
      responseData = { status: 'success', result: result };
    } else if (action === 'deleteActivity') {
      const id = e.parameter.id;
      const result = deleteActivityRecord(id);
      responseData = { status: 'success', result: result };
    } else if (action === 'deleteStaffUser') {
      const studentId = e.parameter.studentId;
      const result = deleteStaffUserRecord(studentId);
      responseData = { status: 'success', result: result };
    } else if (action === 'deleteAdminUser') {
      const username = e.parameter.username;
      const result = deleteAdminUserRecord(username);
      responseData = { status: 'success', result: result };
    }
  } catch (err) {
    responseData = { status: 'error', message: err.toString() };
  } finally {
    SpreadsheetApp.flush();
    clearDataCache();
    lock.releaseLock();
  }

  return ContentService.createTextOutput(JSON.stringify(responseData))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * --- POST API ENDPOINTS (MUTATIONS, APPROVALS & DELETIONS WITH CONCURRENCY LOCK) ---
 */
function doPost(e) {
  let responseData = { status: 'error', message: 'Invalid Request' };

  // Concurrency Protection via ScriptLock
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(25000);
  } catch (lockErr) {
    return ContentService.createTextOutput(JSON.stringify({ status: 'error', message: 'ระบบกำลังประมวลผลคำสั่งอื่นอยู่ กรุณาลองใหม่อีกครั้ง' }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  try {
    let postData = {};
    if (e && e.postData && e.postData.contents) {
      try {
        postData = JSON.parse(e.postData.contents);
      } catch (jsonErr) {
        postData = e.parameter || {};
      }
    } else if (e && e.parameter) {
      postData = e.parameter;
    }

    const action = postData.action;

    if (action === 'registerStaff') {
      const result = saveRegistration(postData.data);
      responseData = { status: 'success', result: result };
    } else if (action === 'bulkRegisterStaff') {
      const result = bulkRegisterStaffRecord(postData.records || postData.data, postData.initialStatus, postData.checkInTime);
      responseData = { status: 'success', result: result };
    } else if (action === 'approveHours') {
      const result = approveHoursRecord(postData.regId, postData.checkInTime, postData.data || postData.record);
      responseData = { status: 'success', result: result };
    } else if (action === 'bulkApproveHours') {
      const result = bulkApproveHoursRecord(postData.regIds, postData.checkInTime, postData.recordsMap);
      responseData = { status: 'success', result: result };
    } else if (action === 'unapproveHours') {
      const result = unapproveHoursRecord(postData.regId, postData.data || postData.record);
      responseData = { status: 'success', result: result };
    } else if (action === 'rejectHours') {
      const result = rejectHoursRecord(postData.regId, postData.data || postData.record);
      responseData = { status: 'success', result: result };
    } else if (action === 'bulkRejectHours') {
      const result = bulkRejectHoursRecord(postData.regIds, postData.recordsMap);
      responseData = { status: 'success', result: result };
    } else if (action === 'createActivity') {
      const result = createActivityRecord(postData.data);
      responseData = { status: 'success', result: result };
    } else if (action === 'updateActivity' || action === 'saveActivity') {
      const result = saveActivityRecord(postData.data);
      responseData = { status: 'success', result: result };
    } else if (action === 'createStaffUser' || action === 'updateStaffUser' || action === 'saveStaffUser') {
      const result = saveStaffUser(postData.data);
      responseData = { status: 'success', result: result };
    } else if (action === 'createAdminUser' || action === 'updateAdminUser' || action === 'saveAdminUser') {
      const result = saveAdminUser(postData.data);
      responseData = { status: 'success', result: result };
    } else if (action === 'deleteActivity') {
      const result = deleteActivityRecord(postData.id || postData.data);
      responseData = { status: 'success', result: result };
    } else if (action === 'deleteStaffUser') {
      const result = deleteStaffUserRecord(postData.studentId || postData.data);
      responseData = { status: 'success', result: result };
    } else if (action === 'deleteAdminUser') {
      const result = deleteAdminUserRecord(postData.username || postData.data);
      responseData = { status: 'success', result: result };
    } else if (action === 'deleteRegistration') {
      const result = deleteRegistrationRecord(postData.regId || postData.data);
      responseData = { status: 'success', result: result };
    } else if (action === 'bulkDeleteRegistrations') {
      const result = bulkDeleteRegistrationsRecord(postData.regIds);
      responseData = { status: 'success', result: result };
    } else if (action === 'createDriveBackup') {
      const backupResult = performGoogleDriveBackup(postData.data);
      responseData = { 
        status: 'success', 
        backupId: backupResult.backupId, 
        fileName: backupResult.fileName,
        fileUrl: backupResult.fileUrl 
      };
    }
  } catch (err) {
    responseData = { status: 'error', message: err.toString() };
  } finally {
    SpreadsheetApp.flush();
    clearDataCache();
    lock.releaseLock();
  }

  return ContentService.createTextOutput(JSON.stringify(responseData))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * --- GOOGLE DRIVE BACKUP ENGINE ---
 * Auto-creates dedicated organized folder path in Drive:
 * Google Drive > SMOIS-WEB > KKU_FIS_StudentUnion_Backup
 */
function performGoogleDriveBackup(clientPayload) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const activities = (clientPayload && clientPayload.activities) || getActivitiesData();
  const registrations = (clientPayload && clientPayload.registrations) || getRegistrationsData();
  const staffUsers = (clientPayload && clientPayload.staffUsers) || getStaffUsersData();
  const adminUsers = (clientPayload && clientPayload.adminUsers) || getAdminUsersData();

  const now = new Date();
  const timeStr = Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyyy-MM-dd_HH-mm-ss');
  const backupId = 'DRV-BAK-' + Date.now().toString().slice(-8);

  const timestampedFileName = `backup_state_${timeStr}.json`;
  const latestFileName = 'latest_system_state.json';

  const backupContent = {
    backupId: backupId,
    timestamp: now.toISOString(),
    system: 'Smo-Staff Activity Registration System (KKU_FIS_StudentUnion)',
    spreadsheetId: ss.getId(),
    summary: {
      totalActivities: activities.length,
      totalRegistrations: registrations.length,
      totalStaffUsers: staffUsers.length,
      totalAdminUsers: adminUsers.length
    },
    data: {
      activities,
      registrations,
      staffUsers,
      adminUsers
    }
  };

  const jsonString = JSON.stringify(backupContent, null, 2);
  let fileUrl = '#';

  try {
    let folder = getTargetDriveFolder();

    // 1. Create / Overwrite latest_system_state.json
    const existingLatestFiles = folder.getFilesByName(latestFileName);
    if (existingLatestFiles.hasNext()) {
      const latestFile = existingLatestFiles.next();
      latestFile.setContent(jsonString);
    } else {
      folder.createFile(latestFileName, jsonString, MimeType.PLAIN_TEXT);
    }

    // 2. Create Historical Timestamped Backup File backup_state_YYYY-MM-DD_HH-mm-ss.json
    const timeFile = folder.createFile(timestampedFileName, jsonString, MimeType.PLAIN_TEXT);
    fileUrl = timeFile.getUrl();

  } catch (e) {
    Logger.log('Drive Backup Error: ' + e.toString());
  }

  // Record log in Backups Sheet
  const backupSheet = getOrCreateSheet(CONFIG.SHEET_BACKUPS, ['BackupID', 'Timestamp', 'FileName', 'FileUrl', 'RecordCount', 'Status']);
  backupSheet.appendRow([backupId, timeStr, timestampedFileName, fileUrl, registrations.length, 'success']);

  return { backupId, fileName: timestampedFileName, fileUrl };
}

/**
 * Get or Create Dedicated Backup Folder Structure:
 * Google Drive > SMOIS-WEB > KKU_FIS_StudentUnion_Backup
 */
function getTargetDriveFolder() {
  if (CONFIG.DRIVE_FOLDER_ID && CONFIG.DRIVE_FOLDER_ID.trim() !== '') {
    try {
      return DriveApp.getFolderById(CONFIG.DRIVE_FOLDER_ID.trim());
    } catch (e) {
      Logger.log('Folder ID search error: ' + e.toString());
    }
  }

  // 1. Parent Folder: "SMOIS-WEB"
  const parentName = CONFIG.PARENT_FOLDER_NAME || 'SMOIS-WEB';
  let parentFolder;
  const parentFolders = DriveApp.getFoldersByName(parentName);
  if (parentFolders.hasNext()) {
    parentFolder = parentFolders.next();
  } else {
    parentFolder = DriveApp.createFolder(parentName);
  }

  // 2. Subfolder: "KKU_FIS_StudentUnion_Backup" inside "SMOIS-WEB"
  const subFolderName = CONFIG.SUB_FOLDER_NAME || 'KKU_FIS_StudentUnion_Backup';
  const subFolders = parentFolder.getFoldersByName(subFolderName);
  if (subFolders.hasNext()) {
    return subFolders.next();
  } else {
    return parentFolder.createFolder(subFolderName);
  }
}

/**
 * --- DATA READ OPERATIONS ---
 */
function onEdit(e) {
  clearDataCache();
}

function onChange(e) {
  clearDataCache();
}

function clearDataCache() {
  try {
    const cache = CacheService.getScriptCache();
    cache.remove('ALL_DATA_FAST');
  } catch (e) {}
}

/**
 * --- PER-ACTIVITY SHEET HELPERS ---
 */
function isSystemSheetName(name) {
  return name === CONFIG.SHEET_ACTIVITIES ||
    name === CONFIG.SHEET_REGISTRATIONS ||
    name === CONFIG.SHEET_STAFF ||
    name === CONFIG.SHEET_ADMIN ||
    name === CONFIG.SHEET_BACKUPS;
}

function sanitizeSheetTitle(title) {
  return String(title || '')
    .replace(/[\[\]\*\?\/\\:]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildActivitySheetName(actId, actTitle) {
  const cleanId = sanitizeSheetTitle(actId);
  const cleanTitle = sanitizeSheetTitle(actTitle);
  let base = cleanId;
  if (cleanTitle) {
    base = cleanId ? (cleanId + '_' + cleanTitle) : cleanTitle;
  }
  if (!base) base = 'Activity_' + Date.now();
  return base.slice(0, 95).trim();
}

function matchSheetToActivityId(sheet, knownActIdSet) {
  const name = sheet.getName();
  if (isSystemSheetName(name)) return '';

  // 1. Direct match against known activity IDs (exact, "<id>_...", or "<id> - ...")
  if (knownActIdSet) {
    const ids = Array.from(knownActIdSet);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (!id) continue;
      if (name === id || name.indexOf(id + '_') === 0 || name.indexOf(id + ' - ') === 0) {
        return id;
      }
    }
  }

  // 2. Pattern match for ACT-YYYY-NNN style prefix
  const prefixMatch = name.match(/^(ACT-[A-Za-z0-9-]+?)(?:_|\s-\s|$)/);
  if (prefixMatch && prefixMatch[1]) {
    return prefixMatch[1].trim();
  }

  // 3. Fallback: inspect sheet header & first data row's ActivityID column
  const lastRow = sheet.getLastRow();
  if (lastRow >= 1) {
    const firstHeader = String(sheet.getRange(1, 1).getValue() || '').trim();
    if (firstHeader === 'RegID' && lastRow >= 2) {
      const rowActId = String(sheet.getRange(2, 8).getValue() || '').trim();
      if (rowActId) return rowActId;
    }
  }

  return '';
}

function getAllActivitySheetsMap(ss, knownActivities) {
  const targetSS = ss || SpreadsheetApp.getActiveSpreadsheet();
  const knownActIdSet = new Set();
  if (Array.isArray(knownActivities)) {
    knownActivities.forEach(a => {
      if (a && a.id) knownActIdSet.add(String(a.id).trim());
    });
  } else {
    const actSheet = targetSS.getSheetByName(CONFIG.SHEET_ACTIVITIES);
    if (actSheet && actSheet.getLastRow() > 1) {
      const idVals = actSheet.getRange(2, 1, actSheet.getLastRow() - 1, 1).getValues();
      for (let i = 0; i < idVals.length; i++) {
        const id = String(idVals[i][0] || '').trim();
        if (id) knownActIdSet.add(id);
      }
    }
  }

  const sheets = targetSS.getSheets();
  const result = {}; // activityId -> { sheet, sheetName }
  for (let i = 0; i < sheets.length; i++) {
    const sh = sheets[i];
    const matchedId = matchSheetToActivityId(sh, knownActIdSet);
    if (matchedId && !result[matchedId]) {
      result[matchedId] = { sheet: sh, sheetName: sh.getName(), activityId: matchedId };
    }
  }
  return result;
}

function findActivitySheet(actId, ss) {
  const cleanId = String(actId || '').trim();
  if (!cleanId) return null;
  const targetSS = ss || SpreadsheetApp.getActiveSpreadsheet();
  const sheets = targetSS.getSheets();
  for (let i = 0; i < sheets.length; i++) {
    const sh = sheets[i];
    const name = sh.getName();
    if (isSystemSheetName(name)) continue;
    if (name === cleanId || name.indexOf(cleanId + '_') === 0 || name.indexOf(cleanId + ' - ') === 0) {
      return sh;
    }
  }
  return null;
}

function getActivityTitleById(actId, fallbackTitle) {
  const cleanId = String(actId || '').trim();
  if (cleanId) {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const actSheet = ss.getSheetByName(CONFIG.SHEET_ACTIVITIES);
    if (actSheet && actSheet.getLastRow() > 1) {
      const vals = actSheet.getRange(2, 1, actSheet.getLastRow() - 1, 2).getValues();
      for (let i = 0; i < vals.length; i++) {
        if (String(vals[i][0] || '').trim() === cleanId) {
          return String(vals[i][1] || fallbackTitle || '').trim();
        }
      }
    }
  }
  return String(fallbackTitle || '').trim();
}

function getOrCreateActivitySheet(actId, actTitle) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const cleanId = String(actId || '').trim();
  const existing = findActivitySheet(cleanId, ss);
  if (existing) return existing;

  const resolvedTitle = getActivityTitleById(cleanId, actTitle);
  let targetName = buildActivitySheetName(cleanId, resolvedTitle);
  if (ss.getSheetByName(targetName)) {
    targetName = buildActivitySheetName(cleanId + '_' + Date.now().toString().slice(-4), resolvedTitle);
  }

  const sheet = ss.insertSheet(targetName);
  sheet.appendRow(REG_HEADERS);
  sheet.getRange(1, 1, 1, REG_HEADERS.length).setFontWeight('bold').setBackground('#1e3a8a').setFontColor('#ffffff');
  sheet.setFrozenRows(1);

  // Migrate any existing legacy registrations for this activity from master Registrations sheet
  const masterRegSheet = ss.getSheetByName(CONFIG.SHEET_REGISTRATIONS);
  if (masterRegSheet && cleanId && masterRegSheet.getLastRow() > 1) {
    const masterRows = masterRegSheet.getDataRange().getValues();
    const tz = Session.getScriptTimeZone();
    const rowsToCopy = [];
    for (let i = 1; i < masterRows.length; i++) {
      const r = masterRows[i];
      if (String(r[7] || '').trim() === cleanId) {
        rowsToCopy.push([
          r[0],
          r[1] instanceof Date ? Utilities.formatDate(r[1], tz, 'yyyy-MM-dd HH:mm:ss') : (r[1] || ''),
          r[2],
          r[3],
          r[4] || '',
          r[5] || '',
          r[6] || '',
          r[7],
          r[8] || resolvedTitle,
          Number(r[9] || 3),
          Number(r[10] || 0),
          r[11] || 'pending',
          r[12] ? (r[12] instanceof Date ? Utilities.formatDate(r[12], tz, 'yyyy-MM-dd HH:mm:ss') : r[12]) : '',
          r[13] || ''
        ]);
      }
    }
    if (rowsToCopy.length > 0) {
      sheet.getRange(2, 1, rowsToCopy.length, REG_HEADERS.length).setValues(rowsToCopy);
    }
  }

  return sheet;
}

function rowToRegistrationObj(row, tz, fallbackActId, fallbackActTitle) {
  const regId = String(row[0] || '').trim();
  const staffId = String(row[2] || '').trim();
  const actId = String(row[7] || fallbackActId || '').trim();
  const actTitle = String(row[8] || fallbackActTitle || '').trim();
  const resolvedRegId = regId || (actId && staffId ? ('REG-' + actId + '-' + staffId) : '');
  return {
    regId: resolvedRegId,
    timestamp: row[1] instanceof Date ? Utilities.formatDate(row[1], tz, 'yyyy-MM-dd HH:mm:ss') : String(row[1] || ''),
    staffId: staffId,
    staffName: String(row[3] || ''),
    major: String(row[4] || ''),
    department: String(row[5] || ''),
    position: String(row[6] || ''),
    activityId: actId,
    activityTitle: actTitle,
    baseHours: Number(row[9] || 3),
    earnedHours: Number(row[10] || 0),
    status: String(row[11] || 'pending'),
    checkInTime: row[12] ? (row[12] instanceof Date ? Utilities.formatDate(row[12], tz, 'yyyy-MM-dd HH:mm:ss') : String(row[12])) : null,
    phone: row[13] ? String(row[13]) : ''
  };
}

function getAllRegistrationsAggregated(ss, activitiesList) {
  const targetSS = ss || SpreadsheetApp.getActiveSpreadsheet();
  const tz = Session.getScriptTimeZone();
  const actTitleMap = {};
  if (Array.isArray(activitiesList)) {
    activitiesList.forEach(a => {
      if (a && a.id) actTitleMap[String(a.id).trim()] = a.title || '';
    });
  }

  const sheetMap = getAllActivitySheetsMap(targetSS, activitiesList);
  const countMap = {};
  const registrations = [];
  const seenRegKeys = new Set();
  const activityIdsWithSheet = new Set();

  // 1. Pull registrations from each dedicated activity sheet first (source of truth)
  Object.keys(sheetMap).forEach(actId => {
    activityIdsWithSheet.add(actId);
    countMap[actId] = 0;
    const sh = sheetMap[actId].sheet;
    const rows = sh.getDataRange().getValues();
    const fallbackTitle = actTitleMap[actId] || '';
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (!String(row[0] || '').trim() && !String(row[2] || '').trim()) continue;
      const obj = rowToRegistrationObj(row, tz, actId, fallbackTitle);
      const dedupKey = obj.regId || (obj.activityId + '::' + obj.staffId);
      if (dedupKey && seenRegKeys.has(dedupKey)) continue;
      if (dedupKey) seenRegKeys.add(dedupKey);
      countMap[obj.activityId] = (countMap[obj.activityId] || 0) + 1;
      registrations.push(obj);
    }
  });

  // 2. Fallback: include legacy rows from master Registrations sheet for activities without a dedicated sheet
  const regSheet = targetSS.getSheetByName(CONFIG.SHEET_REGISTRATIONS);
  if (regSheet && regSheet.getLastRow() > 1) {
    const regRows = regSheet.getDataRange().getValues();
    for (let r = 1; r < regRows.length; r++) {
      const row = regRows[r];
      if (!String(row[0] || '').trim() && !String(row[2] || '').trim()) continue;
      const actId = String(row[7] || '').trim();
      if (actId && activityIdsWithSheet.has(actId)) continue;
      const obj = rowToRegistrationObj(row, tz, actId, actTitleMap[actId] || '');
      const dedupKey = obj.regId || (obj.activityId + '::' + obj.staffId);
      if (dedupKey && seenRegKeys.has(dedupKey)) continue;
      if (dedupKey) seenRegKeys.add(dedupKey);
      countMap[obj.activityId] = (countMap[obj.activityId] || 0) + 1;
      registrations.push(obj);
    }
  }

  return { registrations, countMap, sheetMap };
}

function getRegistrationsByActivityId(actId) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const tz = Session.getScriptTimeZone();
  const cleanId = String(actId || '').trim();
  const fallbackTitle = getActivityTitleById(cleanId, '');
  const sh = findActivitySheet(cleanId, ss);

  if (sh) {
    const rows = sh.getDataRange().getValues();
    const registrations = [];
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (!String(row[0] || '').trim() && !String(row[2] || '').trim()) continue;
      registrations.push(rowToRegistrationObj(row, tz, cleanId, fallbackTitle));
    }
    return { sheetName: sh.getName(), registrations };
  }

  // Fallback to master Registrations sheet if no separate activity sheet exists yet
  const masterSheet = ss.getSheetByName(CONFIG.SHEET_REGISTRATIONS);
  const registrations = [];
  if (masterSheet && masterSheet.getLastRow() > 1) {
    const rows = masterSheet.getDataRange().getValues();
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (String(row[7] || '').trim() === cleanId) {
        registrations.push(rowToRegistrationObj(row, tz, cleanId, fallbackTitle));
      }
    }
  }
  return { sheetName: '', registrations };
}

function syncActivityRegisteredCount(actId) {
  const cleanId = String(actId || '').trim();
  if (!cleanId) return;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const actSheet = ss.getSheetByName(CONFIG.SHEET_ACTIVITIES);
  if (!actSheet || actSheet.getLastRow() <= 1) return;

  const { registrations } = getRegistrationsByActivityId(cleanId);
  const count = registrations.length;
  const rows = actSheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim() === cleanId) {
      actSheet.getRange(i + 1, 9).setValue(count);
      const maxQuota = Number(rows[i][7] || 0);
      const currStatus = String(rows[i][10] || 'open');
      if (maxQuota > 0 && currStatus !== 'closed') {
        if (count >= maxQuota && currStatus === 'open') {
          actSheet.getRange(i + 1, 11).setValue('full');
        } else if (count < maxQuota && currStatus === 'full') {
          actSheet.getRange(i + 1, 11).setValue('open');
        }
      }
      break;
    }
  }
}

function getAllDataFast() {
  const cache = CacheService.getScriptCache();
  try {
    const cached = cache.get('ALL_DATA_FAST');
    if (cached) {
      return JSON.parse(cached);
    }
  } catch (e) {}

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheets = ss.getSheets();
  const map = {};
  for (let i = 0; i < sheets.length; i++) {
    map[sheets[i].getName()] = sheets[i];
  }
  
  const actSheet = map[CONFIG.SHEET_ACTIVITIES] || getOrCreateSheet(CONFIG.SHEET_ACTIVITIES, ACT_HEADERS);
  if (!map[CONFIG.SHEET_REGISTRATIONS]) getOrCreateSheet(CONFIG.SHEET_REGISTRATIONS, REG_HEADERS);
  const staffSheet = map[CONFIG.SHEET_STAFF] || getOrCreateSheet(CONFIG.SHEET_STAFF, ['StudentID', 'FullName', 'Major', 'Year', 'Department', 'Position', 'TargetHours', 'Avatar']);
  const adminSheet = map[CONFIG.SHEET_ADMIN] || getOrCreateSheet(CONFIG.SHEET_ADMIN, ['Username', 'Password', 'FullName', 'Position', 'Role', 'Avatar']);
  const backupSheet = map[CONFIG.SHEET_BACKUPS] || getOrCreateSheet(CONFIG.SHEET_BACKUPS, ['BackupID', 'Timestamp', 'FileName', 'FileUrl', 'RecordCount', 'Status']);

  const actRows = actSheet ? actSheet.getDataRange().getValues() : [];
  const staffRows = staffSheet ? staffSheet.getDataRange().getValues() : [];
  const adminRows = adminSheet ? adminSheet.getDataRange().getValues() : [];
  const backupRows = backupSheet ? backupSheet.getDataRange().getValues() : [];

  const tz = Session.getScriptTimeZone();

  // 1. Parse raw Activities first so we know IDs & Titles
  const rawActivities = [];
  if (actRows.length > 1) {
    for (let i = 1; i < actRows.length; i++) {
      const row = actRows[i];
      const actId = String(row[0] || '').trim();
      if (!actId) continue;
      rawActivities.push({
        id: actId,
        title: String(row[1] || ''),
        category: String(row[2] || ''),
        description: String(row[3] || ''),
        date: row[4] instanceof Date ? Utilities.formatDate(row[4], tz, 'yyyy-MM-dd') : String(row[4] || ''),
        time: String(row[5] || ''),
        location: String(row[6] || ''),
        maxQuota: Number(row[7] || 0),
        storedCount: Number(row[8] || 0),
        hours: Number(row[9] || 3),
        status: String(row[10] || 'open'),
        banner: String(row[11] || '')
      });
    }
  }

  // 2. Pull Registrations from all per-activity sheets (+ legacy Registrations fallback)
  const { registrations, countMap, sheetMap } = getAllRegistrationsAggregated(ss, rawActivities);

  const activitySheets = {};
  Object.keys(sheetMap).forEach(actId => {
    activitySheets[actId] = sheetMap[actId].sheetName;
  });

  const activities = rawActivities.map(a => ({
    id: a.id,
    title: a.title,
    category: a.category,
    description: a.description,
    date: a.date,
    time: a.time,
    location: a.location,
    maxQuota: a.maxQuota,
    registeredCount: countMap[a.id] !== undefined ? countMap[a.id] : a.storedCount,
    hours: a.hours,
    status: a.status,
    banner: a.banner,
    sheetName: activitySheets[a.id] || ''
  }));

  // 3. Process Staff Users
  const staffUsers = [];
  if (staffRows.length > 1) {
    for (let i = 1; i < staffRows.length; i++) {
      const row = staffRows[i];
      staffUsers.push({
        studentId: String(row[0]),
        fullName: String(row[1]),
        major: String(row[2]),
        year: String(row[3]),
        department: String(row[4]),
        position: String(row[5]),
        targetHours: Number(row[6] || 200),
        avatar: String(row[7] || '')
      });
    }
  }

  // 4. Process Admin Users
  const adminUsers = [];
  if (adminRows.length > 1) {
    for (let i = 1; i < adminRows.length; i++) {
      const row = adminRows[i];
      adminUsers.push({
        username: String(row[0]),
        password: String(row[1]),
        fullName: String(row[2]),
        position: String(row[3]),
        role: String(row[4] || 'Admin'),
        avatar: String(row[5] || '')
      });
    }
  }

  // 5. Process Backups
  const backups = [];
  if (backupRows.length > 1) {
    for (let i = 1; i < backupRows.length; i++) {
      const row = backupRows[i];
      backups.push({
        backupId: String(row[0]),
        timestamp: row[1] instanceof Date ? Utilities.formatDate(row[1], tz, 'yyyy-MM-dd HH:mm:ss') : String(row[1]),
        fileName: String(row[2]),
        fileUrl: String(row[3]),
        recordCount: Number(row[4]),
        status: String(row[5])
      });
    }
  }

  const result = { activities, registrations, staffUsers, adminUsers, backups, activitySheets };
  try {
    const jsonStr = JSON.stringify(result);
    if (jsonStr.length < 95000) {
      cache.put('ALL_DATA_FAST', jsonStr, 120);
    }
  } catch (e) {}

  return result;
}

function getActivitiesData() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = getOrCreateSheet(CONFIG.SHEET_ACTIVITIES, ACT_HEADERS);
  const rows = sheet.getDataRange().getValues();
  if (rows.length <= 1) return [];

  const rawActivities = rows.slice(1).map(row => ({
    id: String(row[0] || '').trim(),
    title: String(row[1] || ''),
    category: String(row[2] || ''),
    description: String(row[3] || ''),
    date: row[4] instanceof Date ? Utilities.formatDate(row[4], Session.getScriptTimeZone(), 'yyyy-MM-dd') : String(row[4] || ''),
    time: String(row[5] || ''),
    location: String(row[6] || ''),
    maxQuota: Number(row[7] || 0),
    storedCount: Number(row[8] || 0),
    hours: Number(row[9] || 3),
    status: String(row[10] || 'open'),
    banner: String(row[11] || '')
  })).filter(a => a.id !== '');

  const { countMap, sheetMap } = getAllRegistrationsAggregated(ss, rawActivities);

  return rawActivities.map(a => ({
    id: a.id,
    title: a.title,
    category: a.category,
    description: a.description,
    date: a.date,
    time: a.time,
    location: a.location,
    maxQuota: a.maxQuota,
    registeredCount: countMap[a.id] !== undefined ? countMap[a.id] : a.storedCount,
    hours: a.hours,
    status: a.status,
    banner: a.banner,
    sheetName: sheetMap[a.id] ? sheetMap[a.id].sheetName : ''
  }));
}

function getRegistrationsData() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const actSheet = getOrCreateSheet(CONFIG.SHEET_ACTIVITIES, ACT_HEADERS);
  const actRows = actSheet.getDataRange().getValues();
  const rawActivities = actRows.length > 1
    ? actRows.slice(1).map(r => ({ id: String(r[0] || '').trim(), title: String(r[1] || '') })).filter(a => a.id)
    : [];
  const { registrations } = getAllRegistrationsAggregated(ss, rawActivities);
  return registrations;
}

function getStaffUsersData() {
  const sheet = getOrCreateSheet(CONFIG.SHEET_STAFF, ['StudentID', 'FullName', 'Major', 'Year', 'Department', 'Position', 'TargetHours', 'Avatar']);
  const rows = sheet.getDataRange().getValues();
  if (rows.length <= 1) return [];

  return rows.slice(1).map(row => ({
    studentId: String(row[0]),
    fullName: String(row[1]),
    major: String(row[2]),
    year: String(row[3]),
    department: String(row[4]),
    position: String(row[5]),
    targetHours: Number(row[6] || 200),
    avatar: String(row[7] || '')
  }));
}

function getAdminUsersData() {
  const sheet = getOrCreateSheet(CONFIG.SHEET_ADMIN, ['Username', 'Password', 'FullName', 'Position', 'Role', 'Avatar']);
  const rows = sheet.getDataRange().getValues();
  if (rows.length <= 1) return [];

  return rows.slice(1).map(row => ({
    username: String(row[0]),
    password: String(row[1]),
    fullName: String(row[2]),
    position: String(row[3]),
    role: String(row[4] || 'Admin'),
    avatar: String(row[5] || '')
  }));
}

function getBackupsData() {
  const sheet = getOrCreateSheet(CONFIG.SHEET_BACKUPS, ['BackupID', 'Timestamp', 'FileName', 'FileUrl', 'RecordCount', 'Status']);
  const rows = sheet.getDataRange().getValues();
  if (rows.length <= 1) return [];

  return rows.slice(1).map(row => ({
    backupId: String(row[0]),
    timestamp: row[1] instanceof Date ? Utilities.formatDate(row[1], Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss') : String(row[1]),
    fileName: String(row[2]),
    fileUrl: String(row[3]),
    recordCount: Number(row[4]),
    status: String(row[5])
  }));
}

/**
 * --- DATA SAVE & APPROVAL OPERATIONS WITH ANTI-DUPLICATION & CONCURRENCY CHECKS ---
 */
function buildRegistrationRowArray(data, statusOverride, earnedHoursOverride, checkInTimeOverride) {
  const tz = Session.getScriptTimeZone();
  const baseHrs = Number(data.baseHours || data.hours || 3);
  const status = statusOverride !== undefined ? statusOverride : (data.status || 'pending');
  const earnedHrs = earnedHoursOverride !== undefined ? earnedHoursOverride : (status === 'approved' ? baseHrs : 0);
  const checkIn = checkInTimeOverride !== undefined ? checkInTimeOverride : (data.checkInTime || '');
  return [
    data.regId || ('REG-' + Date.now()),
    data.timestamp || Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd HH:mm:ss'),
    data.staffId || '',
    data.staffName || '',
    data.major || '',
    data.department || '',
    data.position || '',
    data.activityId || '',
    data.activityTitle || '',
    baseHrs,
    earnedHrs,
    status,
    checkIn,
    data.phone || ''
  ];
}

function saveRegistration(data) {
  if (!data || !data.staffId || !data.activityId) return false;

  const actTitle = data.activityTitle || getActivityTitleById(data.activityId, '');
  data.activityTitle = actTitle;

  // 1. Create or get dedicated sheet for this activity (auto-migrates any legacy rows)
  const actSheet = getOrCreateActivitySheet(data.activityId, actTitle);
  const actRows = actSheet.getDataRange().getValues();

  // Anti-duplication check in activity's own sheet
  for (let i = 1; i < actRows.length; i++) {
    if (String(actRows[i][2]).trim() === String(data.staffId).trim()) {
      return false;
    }
  }

  const rowValues = buildRegistrationRowArray(data, 'pending', 0, '');
  actSheet.appendRow(rowValues);

  // 2. Keep master Registrations sheet synced as a consolidated log
  const masterSheet = getOrCreateSheet(CONFIG.SHEET_REGISTRATIONS, REG_HEADERS);
  const masterRows = masterSheet.getDataRange().getValues();
  let existsInMaster = false;
  for (let i = 1; i < masterRows.length; i++) {
    if (String(masterRows[i][2]).trim() === String(data.staffId).trim() &&
        String(masterRows[i][7]).trim() === String(data.activityId).trim()) {
      existsInMaster = true;
      break;
    }
  }
  if (!existsInMaster) {
    masterSheet.appendRow(rowValues);
  }

  syncActivityRegisteredCount(data.activityId);
  return true;
}

function bulkRegisterStaffRecord(records, initialStatus, checkInTime) {
  if (!Array.isArray(records) || records.length === 0) {
    return { success: false, count: 0, skipped: 0 };
  }

  const tz = Session.getScriptTimeZone();
  const isApproved = String(initialStatus || '').trim() === 'approved';
  const targetStatus = isApproved ? 'approved' : 'pending';
  const resolvedCheckIn = isApproved
    ? (checkInTime || Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd HH:mm:ss'))
    : '';

  const masterSheet = getOrCreateSheet(CONFIG.SHEET_REGISTRATIONS, REG_HEADERS);
  const masterRows = masterSheet.getDataRange().getValues();
  const masterKeySet = new Set();
  for (let i = 1; i < masterRows.length; i++) {
    const key = String(masterRows[i][2] || '').trim() + '::' + String(masterRows[i][7] || '').trim();
    masterKeySet.add(key);
  }

  // Group records by activityId so each activity sheet is opened & written in 1 batch
  const byActivity = {};
  records.forEach(rec => {
    if (!rec || !rec.staffId || !rec.activityId) return;
    const actId = String(rec.activityId).trim();
    if (!byActivity[actId]) byActivity[actId] = [];
    byActivity[actId].push(rec);
  });

  let insertedCount = 0;
  let skippedCount = 0;
  const masterRowsToAppend = [];

  Object.keys(byActivity).forEach(actId => {
    const group = byActivity[actId];
    const sampleTitle = group[0].activityTitle || getActivityTitleById(actId, '');
    const actSheet = getOrCreateActivitySheet(actId, sampleTitle);
    const actRows = actSheet.getDataRange().getValues();

    const existingStaffIds = new Set();
    for (let i = 1; i < actRows.length; i++) {
      const sid = String(actRows[i][2] || '').trim();
      if (sid) existingStaffIds.add(sid);
    }

    const actRowsToAppend = [];
    group.forEach(rec => {
      const sid = String(rec.staffId || '').trim();
      if (!sid || existingStaffIds.has(sid)) {
        skippedCount++;
        return;
      }
      existingStaffIds.add(sid);

      const baseHrs = Number(rec.baseHours || rec.hours || 3);
      const earnedHrs = isApproved ? baseHrs : 0;
      const rowValues = buildRegistrationRowArray(
        { ...rec, activityTitle: rec.activityTitle || sampleTitle },
        targetStatus,
        earnedHrs,
        resolvedCheckIn
      );

      actRowsToAppend.push(rowValues);
      insertedCount++;

      const masterKey = sid + '::' + actId;
      if (!masterKeySet.has(masterKey)) {
        masterKeySet.add(masterKey);
        masterRowsToAppend.push(rowValues);
      }
    });

    if (actRowsToAppend.length > 0) {
      const startRow = actSheet.getLastRow() + 1;
      actSheet.getRange(startRow, 1, actRowsToAppend.length, REG_HEADERS.length).setValues(actRowsToAppend);
    }

    syncActivityRegisteredCount(actId);
  });

  if (masterRowsToAppend.length > 0) {
    const masterStartRow = masterSheet.getLastRow() + 1;
    masterSheet.getRange(masterStartRow, 1, masterRowsToAppend.length, REG_HEADERS.length).setValues(masterRowsToAppend);
  }

  return { success: true, count: insertedCount, skipped: skippedCount };
}

function updateRegistrationStatusInSheet(sheet, searchId, targetStatus, checkInTime) {
  if (!sheet || sheet.getLastRow() <= 1) return false;
  const rows = sheet.getDataRange().getValues();
  let updated = false;
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]).trim() === searchId) {
      const baseHrs = Number(rows[i][9] || 3);
      const earned = targetStatus === 'approved' ? baseHrs : 0;
      const checkInVal = targetStatus === 'approved'
        ? (checkInTime || Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss'))
        : '';
      sheet.getRange(i + 1, 11).setValue(earned);
      sheet.getRange(i + 1, 12).setValue(targetStatus);
      sheet.getRange(i + 1, 13).setValue(checkInVal);
      updated = true;
    }
  }
  return updated;
}

function updateRegistrationStatusAcrossSheets(regId, targetStatus, checkInTime, data) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const searchId = String(regId || '').trim();
  if (!searchId) return false;

  const tz = Session.getScriptTimeZone();
  const resolvedCheckIn = targetStatus === 'approved'
    ? (checkInTime || Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd HH:mm:ss'))
    : '';

  let foundAny = false;
  const sheetMap = getAllActivitySheetsMap(ss);

  // If activityId is known and doesn't have a dedicated sheet yet, create/migrate it first
  if (data && data.activityId && !sheetMap[String(data.activityId).trim()]) {
    const actSh = getOrCreateActivitySheet(data.activityId, data.activityTitle);
    sheetMap[String(data.activityId).trim()] = { sheet: actSh, sheetName: actSh.getName(), activityId: String(data.activityId).trim() };
  }

  // Update in all dedicated activity sheets
  Object.keys(sheetMap).forEach(actId => {
    if (updateRegistrationStatusInSheet(sheetMap[actId].sheet, searchId, targetStatus, resolvedCheckIn)) {
      foundAny = true;
    }
  });

  // Update in master Registrations sheet as well
  const masterSheet = getOrCreateSheet(CONFIG.SHEET_REGISTRATIONS, REG_HEADERS);
  if (updateRegistrationStatusInSheet(masterSheet, searchId, targetStatus, resolvedCheckIn)) {
    foundAny = true;
  }

  if (foundAny) return true;

  // Self-Healing Fallback: if registration did not exist yet, append to both activity sheet and master sheet
  if (data && data.staffId) {
    const baseHrs = Number(data.baseHours || data.hours || 3);
    const earned = targetStatus === 'approved' ? baseHrs : 0;
    const rowData = buildRegistrationRowArray(
      { ...data, regId: data.regId || searchId },
      targetStatus,
      earned,
      resolvedCheckIn
    );
    if (data.activityId) {
      const actSheet = getOrCreateActivitySheet(data.activityId, data.activityTitle);
      actSheet.appendRow(rowData);
      syncActivityRegisteredCount(data.activityId);
    }
    masterSheet.appendRow(rowData);
    return true;
  }

  return false;
}

function approveHoursRecord(regId, checkInTime, data) {
  return updateRegistrationStatusAcrossSheets(regId, 'approved', checkInTime, data);
}

function unapproveHoursRecord(regId, data) {
  return updateRegistrationStatusAcrossSheets(regId, 'pending', '', data);
}

function rejectHoursRecord(regId, data) {
  return updateRegistrationStatusAcrossSheets(regId, 'rejected', '', data);
}

function bulkUpdateRegistrationStatus(regIds, targetStatus, checkInTime, recordsMap) {
  if (!Array.isArray(regIds) || regIds.length === 0) return { success: false, count: 0 };
  const idSet = new Set(regIds.map(id => String(id).trim()).filter(Boolean));
  if (idSet.size === 0) return { success: false, count: 0 };

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const tz = Session.getScriptTimeZone();
  const resolvedCheckIn = targetStatus === 'approved'
    ? (checkInTime || Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd HH:mm:ss'))
    : '';

  const updatedIds = new Set();
  const sheetMap = getAllActivitySheetsMap(ss);

  // Batch update columns 11-13 (EarnedHours, Status, CheckInTime) in a single setValues() call per sheet
  const processSheet = (sh) => {
    if (!sh || sh.getLastRow() <= 1) return;
    const rows = sh.getDataRange().getValues();
    const statusBlock = [];
    let sheetDirty = false;
    for (let i = 1; i < rows.length; i++) {
      const rId = String(rows[i][0] || '').trim();
      if (idSet.has(rId)) {
        const baseHrs = Number(rows[i][9] || 3);
        const earned = targetStatus === 'approved' ? baseHrs : 0;
        statusBlock.push([earned, targetStatus, resolvedCheckIn]);
        updatedIds.add(rId);
        sheetDirty = true;
      } else {
        const existingCheckIn = rows[i][12] instanceof Date
          ? Utilities.formatDate(rows[i][12], tz, 'yyyy-MM-dd HH:mm:ss')
          : (rows[i][12] || '');
        statusBlock.push([rows[i][10], rows[i][11], existingCheckIn]);
      }
    }
    if (sheetDirty && statusBlock.length > 0) {
      sh.getRange(2, 11, statusBlock.length, 3).setValues(statusBlock);
    }
  };

  Object.keys(sheetMap).forEach(actId => processSheet(sheetMap[actId].sheet));
  const masterSheet = getOrCreateSheet(CONFIG.SHEET_REGISTRATIONS, REG_HEADERS);
  processSheet(masterSheet);

  // Self-healing batch insert for any missing IDs supplied via recordsMap
  if (recordsMap && typeof recordsMap === 'object') {
    const missingByActivity = {};
    const missingMasterRows = [];

    idSet.forEach(rId => {
      if (!updatedIds.has(rId) && recordsMap[rId]) {
        const rec = recordsMap[rId];
        const baseHrs = Number(rec.baseHours || rec.hours || 3);
        const earned = targetStatus === 'approved' ? baseHrs : 0;
        const rowData = buildRegistrationRowArray(
          { ...rec, regId: rec.regId || rId },
          targetStatus,
          earned,
          resolvedCheckIn
        );
        const actId = String(rec.activityId || '').trim();
        if (actId) {
          if (!missingByActivity[actId]) missingByActivity[actId] = { title: rec.activityTitle || '', rows: [] };
          missingByActivity[actId].rows.push(rowData);
        }
        missingMasterRows.push(rowData);
        updatedIds.add(rId);
      }
    });

    Object.keys(missingByActivity).forEach(actId => {
      const pack = missingByActivity[actId];
      const actSheet = getOrCreateActivitySheet(actId, pack.title);
      if (pack.rows.length > 0) {
        actSheet.getRange(actSheet.getLastRow() + 1, 1, pack.rows.length, REG_HEADERS.length).setValues(pack.rows);
        syncActivityRegisteredCount(actId);
      }
    });

    if (missingMasterRows.length > 0) {
      masterSheet.getRange(masterSheet.getLastRow() + 1, 1, missingMasterRows.length, REG_HEADERS.length).setValues(missingMasterRows);
    }
  }

  return { success: true, count: updatedIds.size };
}

function bulkApproveHoursRecord(regIds, checkInTime, recordsMap) {
  return bulkUpdateRegistrationStatus(regIds, 'approved', checkInTime, recordsMap);
}

function bulkRejectHoursRecord(regIds, recordsMap) {
  return bulkUpdateRegistrationStatus(regIds, 'rejected', '', recordsMap);
}

/**
 * Deduplicate any existing duplicate activity IDs in Google Sheet (Self-healing database mechanism)
 */
function fixDuplicateActivityIdsInSheet() {
  const sheet = getOrCreateSheet(CONFIG.SHEET_ACTIVITIES, ['ID', 'Title', 'Category', 'Description', 'Date', 'Time', 'Location', 'MaxQuota', 'RegisteredCount', 'Hours', 'Status', 'Banner']);
  const rows = sheet.getDataRange().getValues();
  if (rows.length <= 1) return;

  const seenIds = new Set();
  let maxNum = 0;

  for (let i = 1; i < rows.length; i++) {
    const idStr = String(rows[i][0] || '').trim();
    const match = idStr.match(/(\d+)$/);
    if (match) {
      const num = parseInt(match[1], 10);
      if (!isNaN(num) && num > maxNum) maxNum = num;
    }
  }

  const year = new Date().getFullYear();
  let counter = maxNum + 1;

  for (let i = 1; i < rows.length; i++) {
    const rawId = String(rows[i][0] || '').trim();
    if (!rawId || seenIds.has(rawId)) {
      let freshId = '';
      do {
        freshId = 'ACT-' + year + '-' + String(counter).padStart(3, '0');
        counter++;
      } while (seenIds.has(freshId));

      sheet.getRange(i + 1, 1).setValue(freshId);
      seenIds.add(freshId);
    } else {
      seenIds.add(rawId);
    }
  }
}

function createActivityRecord(data) {
  if (!data) data = {};
  fixDuplicateActivityIdsInSheet();

  const sheet = getOrCreateSheet(CONFIG.SHEET_ACTIVITIES, ['ID', 'Title', 'Category', 'Description', 'Date', 'Time', 'Location', 'MaxQuota', 'RegisteredCount', 'Hours', 'Status', 'Banner']);
  const rows = sheet.getDataRange().getValues();

  const existingIds = new Set();
  let maxNum = 0;
  for (let i = 1; i < rows.length; i++) {
    const existingId = String(rows[i][0] || '').trim();
    if (existingId) existingIds.add(existingId);
    const match = existingId.match(/(\d+)$/);
    if (match) {
      const num = parseInt(match[1], 10);
      if (!isNaN(num) && num > maxNum) maxNum = num;
    }
  }

  const year = new Date().getFullYear();
  let finalId = data.id ? String(data.id).trim() : '';

  // GUARANTEE uniqueness: if missing or already exists in sheet, generate fresh ID
  if (!finalId || existingIds.has(finalId)) {
    let counter = maxNum + 1;
    do {
      finalId = 'ACT-' + year + '-' + String(counter).padStart(3, '0');
      counter++;
    } while (existingIds.has(finalId));
    data.id = finalId;
  }

  sheet.appendRow([
    data.id,
    data.title || '',
    data.category || 'กิจกรรม',
    data.description || '',
    data.date || '',
    data.time || '',
    data.location || '',
    Number(data.maxQuota || 0),
    0,
    Number(data.hours || 3),
    data.status || 'open',
    data.banner || ''
  ]);
  return { success: true, id: data.id };
}

function saveActivityRecord(data) {
  if (!data) return false;
  if (!data.id || String(data.id).trim() === '') {
    return createActivityRecord(data);
  }

  fixDuplicateActivityIdsInSheet();

  const sheet = getOrCreateSheet(CONFIG.SHEET_ACTIVITIES, ['ID', 'Title', 'Category', 'Description', 'Date', 'Time', 'Location', 'MaxQuota', 'RegisteredCount', 'Hours', 'Status', 'Banner']);
  const rows = sheet.getDataRange().getValues();

  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]).trim() === String(data.id).trim()) {
      if (data.title !== undefined) sheet.getRange(i + 1, 2).setValue(data.title);
      if (data.category !== undefined) sheet.getRange(i + 1, 3).setValue(data.category || 'กิจกรรม');
      if (data.description !== undefined) sheet.getRange(i + 1, 4).setValue(data.description);
      if (data.date !== undefined) sheet.getRange(i + 1, 5).setValue(data.date);
      if (data.time !== undefined) sheet.getRange(i + 1, 6).setValue(data.time);
      if (data.location !== undefined) sheet.getRange(i + 1, 7).setValue(data.location);
      if (data.maxQuota !== undefined) sheet.getRange(i + 1, 8).setValue(Number(data.maxQuota));
      if (data.hours !== undefined) sheet.getRange(i + 1, 10).setValue(Number(data.hours));
      if (data.status !== undefined) sheet.getRange(i + 1, 11).setValue(data.status);
      if (data.banner !== undefined) sheet.getRange(i + 1, 12).setValue(data.banner);

      // Rename existing activity registration sheet if title changed
      if (data.title !== undefined) {
        try {
          const existingActSheet = findActivitySheet(data.id);
          if (existingActSheet) {
            const newSheetName = buildActivitySheetName(data.id, data.title);
            if (newSheetName && existingActSheet.getName() !== newSheetName && !SpreadsheetApp.getActiveSpreadsheet().getSheetByName(newSheetName)) {
              existingActSheet.setName(newSheetName);
            }
          }
        } catch (renameErr) {}
      }

      return { success: true, id: data.id };
    }
  }

  return createActivityRecord(data);
}

function saveActivity(data) {
  return saveActivityRecord(data);
}

function saveStaffUser(data) {
  const sheet = getOrCreateSheet(CONFIG.SHEET_STAFF, ['StudentID', 'FullName', 'Major', 'Year', 'Department', 'Position', 'TargetHours', 'Avatar']);
  const rows = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(data.studentId)) {
      sheet.getRange(i + 1, 2).setValue(data.fullName);
      sheet.getRange(i + 1, 3).setValue(data.major);
      sheet.getRange(i + 1, 4).setValue(data.year);
      sheet.getRange(i + 1, 5).setValue(data.department);
      sheet.getRange(i + 1, 6).setValue(data.position);
      sheet.getRange(i + 1, 7).setValue(Number(data.targetHours || 200));
      if (data.avatar !== undefined && data.avatar !== null && data.avatar !== '') {
        sheet.getRange(i + 1, 8).setValue(data.avatar);
      }
      return true;
    }
  }
  sheet.appendRow([data.studentId, data.fullName, data.major, data.year, data.department, data.position, Number(data.targetHours || 200), data.avatar || '']);
  return true;
}

function saveAdminUser(data) {
  const sheet = getOrCreateSheet(CONFIG.SHEET_ADMIN, ['Username', 'Password', 'FullName', 'Position', 'Role', 'Avatar']);
  const rows = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(data.username)) {
      if (data.password) sheet.getRange(i + 1, 2).setValue(data.password);
      sheet.getRange(i + 1, 3).setValue(data.fullName);
      sheet.getRange(i + 1, 4).setValue(data.position);
      sheet.getRange(i + 1, 5).setValue(data.role || 'Admin');
      if (data.avatar !== undefined && data.avatar !== null && data.avatar !== '') {
        sheet.getRange(i + 1, 6).setValue(data.avatar);
      }
      return true;
    }
  }
  sheet.appendRow([data.username, data.password, data.fullName, data.position, data.role || 'Admin', data.avatar || '']);
  return true;
}

/**
 * --- DATA AUTOMATED DELETE OPERATIONS FROM GOOGLE SHEETS ---
 */
function deleteActivityRecord(id) {
  const sheet = getOrCreateSheet(CONFIG.SHEET_ACTIVITIES, ['ID', 'Title', 'Category', 'Description', 'Date', 'Time', 'Location', 'MaxQuota', 'RegisteredCount', 'Hours', 'Status', 'Banner']);
  const rows = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(id)) {
      sheet.deleteRow(i + 1);
      return true;
    }
  }
  return false;
}

function deleteStaffUserRecord(studentId) {
  const sheet = getOrCreateSheet(CONFIG.SHEET_STAFF, ['StudentID', 'FullName', 'Major', 'Year', 'Department', 'Position', 'TargetHours']);
  const rows = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(studentId)) {
      sheet.deleteRow(i + 1);
      return true;
    }
  }
  return false;
}

function deleteAdminUserRecord(username) {
  const sheet = getOrCreateSheet(CONFIG.SHEET_ADMIN, ['Username', 'Password', 'FullName', 'Position', 'Role']);
  const rows = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(username)) {
      sheet.deleteRow(i + 1);
      return true;
    }
  }
  return false;
}

function deleteRegistrationRecord(regId) {
  const res = bulkDeleteRegistrationsRecord([regId]);
  return res.count > 0;
}

function bulkDeleteRegistrationsRecord(regIds) {
  if (!Array.isArray(regIds) || regIds.length === 0) return { success: false, count: 0 };
  const idSet = new Set(regIds.map(id => String(id || '').trim()).filter(Boolean));
  if (idSet.size === 0) return { success: false, count: 0 };

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheetMap = getAllActivitySheetsMap(ss);
  const affectedActIds = new Set();
  const deletedIds = new Set();

  const deleteFromSheet = (sh, fallbackActId) => {
    if (!sh || sh.getLastRow() <= 1) return;
    const rows = sh.getDataRange().getValues();
    const keptRows = [rows[0]];
    let removedCount = 0;

    for (let i = 1; i < rows.length; i++) {
      const rId = String(rows[i][0] || '').trim();
      if (idSet.has(rId)) {
        const actId = String(rows[i][7] || fallbackActId || '').trim();
        if (actId) affectedActIds.add(actId);
        deletedIds.add(rId);
        removedCount++;
      } else {
        keptRows.push(rows[i]);
      }
    }

    if (removedCount === 0) return;

    if (removedCount <= 5) {
      // Small delete: delete backwards directly
      for (let i = rows.length - 1; i >= 1; i--) {
        const rId = String(rows[i][0] || '').trim();
        if (idSet.has(rId)) {
          sh.deleteRow(i + 1);
        }
      }
    } else {
      // Large batch delete: rewrite kept rows in 1 batch and remove trailing rows in 1 call
      const numCols = rows[0].length;
      if (keptRows.length > 1) {
        sh.getRange(2, 1, keptRows.length - 1, numCols).setValues(keptRows.slice(1));
      }
      const rowsToRemove = rows.length - keptRows.length;
      if (rowsToRemove > 0) {
        sh.deleteRows(keptRows.length + 1, rowsToRemove);
      }
    }
  };

  Object.keys(sheetMap).forEach(actId => deleteFromSheet(sheetMap[actId].sheet, actId));
  const masterSheet = getOrCreateSheet(CONFIG.SHEET_REGISTRATIONS, REG_HEADERS);
  deleteFromSheet(masterSheet, '');

  affectedActIds.forEach(actId => syncActivityRegisteredCount(actId));

  return { success: true, count: deletedIds.size };
}

/**
 * --- HELPER: GET OR CREATE SHEET WITH STYLED HEADERS ---
 */
function getOrCreateSheet(sheetName, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
    sheet.appendRow(headers);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold').setBackground('#1e3a8a').setFontColor('#ffffff');
  }
  return sheet;
}

function parseSafeNumber(val, defaultVal) {
  if (val === null || val === undefined || val === '') return defaultVal !== undefined ? defaultVal : 0;
  if (typeof val === 'number') return isNaN(val) ? (defaultVal || 0) : val;
  const cleaned = String(val).replace(/[^0-9.]/g, '');
  const parsed = parseFloat(cleaned);
  return isNaN(parsed) ? (defaultVal !== undefined ? defaultVal : 0) : parsed;
}
