// Optional one-time Google Apps Script connection. Never uses chat credentials.
export const SHEET_ID = "1Jo6qJNyYw4DcHWyzvEefV_5Sf8MSOYNS1qfo1Eemi7w";
export const SHEET_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`;
export function connectionScript(key) {
  return `// Adarsh purchase desk: deploy as a Web app, execute as yourself.
const SHEET_ID = ${JSON.stringify(SHEET_ID)};
const CONNECTION_KEY = ${JSON.stringify(key)};
function doPost(e) {
  const reply = value => ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
  let lock;
  try {
    if (!e.postData || e.postData.contents.length > 5000000) throw new Error('Invalid request');
    const payload = JSON.parse(e.postData.contents);
    if (payload.key !== CONNECTION_KEY) throw new Error('Connection key does not match');
    if (!/^[a-zA-Z0-9-]{1,100}$/.test(payload.invoiceId)) throw new Error('Invalid invoice identifier');
    const names = ['Verified purchases','Needs checking','Invoice record'];
    if (!payload.tables || names.some(name => !Array.isArray(payload.tables[name]) || !payload.tables[name].length)) throw new Error('Missing purchase tables');
    const prepared=names.map(name=>{
      const input=payload.tables[name];
      if(input.length>10000||input[0].length>40||input.some(row=>!Array.isArray(row)||row.length!==input[0].length))throw new Error('Invalid table');
      return {name,input};
    });
    lock=LockService.getScriptLock();lock.waitLock(30000);
    const book=SpreadsheetApp.openById(SHEET_ID);
    // Only these three dedicated tabs are touched. Other invoices are retained.
    const writes=prepared.map(({name,input})=>{
      const sheet=book.getSheetByName(name)||book.insertSheet(name);
      const current=sheet.getLastRow()?sheet.getDataRange().getValues():[];
      if(current.length&&current[0][0]!=='Purchase desk ID')throw new Error('Unexpected header in '+name);
      const retained=current.slice(1).filter(row=>row[0]&&String(row[0])!==payload.invoiceId);
      const rows=[['Purchase desk ID'].concat(input[0])].concat(retained,input.slice(1).map(row=>[payload.invoiceId].concat(row)));
      const width=rows[0].length;
      return {sheet,rows:rows.map(row=>Array.from({length:width},(_,i)=>{const v=row[i]??'';return typeof v==='string'&&/^[=+@-]/.test(v)?"'"+v:v;})),width,oldRows:current.length};
    });
    writes.forEach(({sheet,rows,width,oldRows})=>{
      if(sheet.getMaxRows()<rows.length)sheet.insertRowsAfter(sheet.getMaxRows(),rows.length-sheet.getMaxRows());
      if(sheet.getMaxColumns()<width)sheet.insertColumnsAfter(sheet.getMaxColumns(),width-sheet.getMaxColumns());
      sheet.getRange(1,1,rows.length,width).setNumberFormat('@').setValues(rows);
      if(oldRows>rows.length)sheet.getRange(rows.length+1,1,oldRows-rows.length,width).clearContent();
      sheet.setFrozenRows(1);sheet.hideColumns(1);
      sheet.getRange(1,1,1,width).setBackground('#eeeeee').setFontWeight('bold');
    });
    SpreadsheetApp.flush();
    return reply({ok:true,invoiceId:payload.invoiceId});
  } catch(err) { return reply({ok:false,error:String(err.message||err)}); }
  finally {if(lock&&lock.hasLock())lock.releaseLock();}
}`;
}
export async function saveGoogle(config, invoiceId, tables) {
  if (
    !/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(
      config.endpoint || "",
    )
  )
    throw new Error("Connect Google Sheets once before saving.");
  if (!config.key) throw new Error("The Google connection key is missing.");
  const res = await fetch(config.endpoint, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ key: config.key, invoiceId, tables }),
    signal: AbortSignal.timeout(60000),
    credentials: "omit",
  });
  if (!res.ok)
    throw new Error(
      "Google did not confirm the save. Check the connection and try again.",
    );
  let result;
  try {
    result = await res.json();
  } catch {
    throw new Error(
      "Google returned a sign-in page instead of a save confirmation. Check the Web app deployment access.",
    );
  }
  if (!result.ok || result.invoiceId !== invoiceId)
    throw new Error(
      result.error ||
        "Google did not confirm this bill. Try again; the same bill will be updated without duplicates.",
    );
  return result;
}
