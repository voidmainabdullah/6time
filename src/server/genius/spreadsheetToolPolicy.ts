// Exact documented capability subset, pinned to the user's connected toolkit.
// Sources: https://docs.composio.dev/toolkits/{googlesheets,excel,airtable,zoho_sheet}
export const SPREADSHEET_TOOLKITS = new Set(['googlesheets','excel','airtable','zoho_sheet'])
export const documentedSheetReads = new Set([
 'GOOGLESHEETS_VALUES_GET','GOOGLESHEETS_GET_SPREADSHEET_INFO','GOOGLESHEETS_GET_SHEET_NAMES','GOOGLESHEETS_SEARCH_SPREADSHEETS',
 'GOOGLESHEETS_GET_TABLE_SCHEMA','GOOGLESHEETS_LIST_TABLES','GOOGLESHEETS_LIST_CHARTS','GOOGLESHEETS_LOOKUP_SPREADSHEET_ROW',
 'GOOGLESHEETS_AGGREGATE_COLUMN_DATA','GOOGLESHEETS_QUERY_TABLE','GOOGLESHEETS_GET_CONDITIONAL_FORMAT_RULES','GOOGLESHEETS_GET_DATA_VALIDATION_RULES',
 'EXCEL_GET_RANGE','EXCEL_GET_SHAREPOINT_RANGE','EXCEL_GET_TABLE','EXCEL_GET_TABLE_RANGE','EXCEL_GET_TABLE_ROW',
 'EXCEL_GET_WORKSHEET','EXCEL_GET_WORKBOOK','EXCEL_LIST_WORKSHEETS','EXCEL_LIST_TABLE_ROWS','EXCEL_LIST_TABLE_COLUMNS',
 'EXCEL_LIST_TABLES','EXCEL_LIST_WORKBOOK_TABLES','EXCEL_GET_WORKSHEET_USED_RANGE','EXCEL_GET_RANGE_FORMAT','EXCEL_GET_CHART',
 'EXCEL_LIST_CHARTS','EXCEL_LIST_PIVOT_TABLES','EXCEL_GET_PIVOT_TABLE','EXCEL_GET_SHAREPOINT_WORKSHEET',
 'EXCEL_LIST_SHAREPOINT_TABLES','EXCEL_LIST_SHAREPOINT_WORKSHEETS','EXCEL_LIST_FILES','EXCEL_GET_DRIVE_ITEM','EXCEL_SEARCH_FILES',
 'AIRTABLE_GET_BASE_METADATA','AIRTABLE_GET_BASE_SCHEMA','AIRTABLE_GET_RECORD','AIRTABLE_LIST_BASES','AIRTABLE_LIST_RECORDS',
 'AIRTABLE_LIST_COMMENTS','AIRTABLE_GET_USER_INFO','AIRTABLE_WHO_AM_I',
 'ZOHO_SHEET_GET_CONTENT_OF_CELL','ZOHO_SHEET_GET_CONTENT_OF_RANGE','ZOHO_SHEET_GET_CONTENT_OF_NAMED_RANGE',
 'ZOHO_SHEET_GET_CONTENT_OF_WORKSHEET','ZOHO_SHEET_FETCH_RECORDS','ZOHO_SHEET_FETCH_RECORDS_FROM_TABLE',
 'ZOHO_SHEET_FETCH_RECORDS_FROM_WORKSHEET','ZOHO_SHEET_GET_USED_AREA','ZOHO_SHEET_GET_PIVOT_DATA',
 'ZOHO_SHEET_LIST_ALL_WORKBOOKS','ZOHO_SHEET_LIST_ALL_WORKSHEET','ZOHO_SHEET_LIST_ALL_TABLES','ZOHO_SHEET_LIST_CHART',
 'ZOHO_SHEET_LIST_ALL_NAMED_RANGES','ZOHO_SHEET_LIST_ALL_PIVOT_TABLES','ZOHO_SHEET_FIND',
])
export const documentedSheetWrites=new Set([
 'GOOGLESHEETS_VALUES_UPDATE','GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND','GOOGLESHEETS_ADD_SHEET',
 'GOOGLESHEETS_CREATE_GOOGLE_SHEET1','EXCEL_UPDATE_RANGE','EXCEL_UPDATE_SHAREPOINT_RANGE','EXCEL_ADD_TABLE_ROW',
 'EXCEL_UPDATE_TABLE_ROW','EXCEL_ADD_WORKSHEET','EXCEL_CREATE_WORKBOOK',
 'AIRTABLE_UPDATE_RECORD','AIRTABLE_CREATE_RECORD','AIRTABLE_CREATE_RECORDS','AIRTABLE_CREATE_COMMENT','AIRTABLE_UPDATE_COMMENT',
 'ZOHO_SHEET_SET_CONTENT_TO_CELL','ZOHO_SHEET_SET_CONTENT_TO_RANGE','ZOHO_SHEET_CREATE_WORKBOOK','ZOHO_SHEET_CREATE_WORKSHEET',
])
function colNumber(col:string){return [...col.toUpperCase()].reduce((a,c)=>a*26+c.charCodeAt(0)-64,0)}
function rangeSize(raw:string):{rows:number;cols:number}|undefined {
 // Require explicitly bounded cells, optionally prefixed with a sheet name, reject external workbook references and multi-area ranges.
 const pieces=raw.split('!');if(pieces.length>2||/\[|\]/.test(raw))return undefined
 const m=/^\$?([A-Z]{1,3})\$?([1-9][0-9]{0,6})(?::\$?([A-Z]{1,3})\$?([1-9][0-9]{0,6}))?$/i.exec(pieces.at(-1)??'')
 if(!m)return undefined
 const x=colNumber(m[1]),y=Number(m[2]),xx=colNumber(m[3]??m[1]),yy=Number(m[4]??m[2])
 return xx>=x&&yy>=y&&xx<=18278&&yy<=1048576&&(xx-x+1)*(yy-y+1)<=10000?{rows:yy-y+1,cols:xx-x+1}:undefined
}
export const boundedCellRange=(raw:string)=>rangeSize(raw)!==undefined
const rangedWrites=new Set(['GOOGLESHEETS_VALUES_UPDATE','GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND','EXCEL_UPDATE_RANGE','EXCEL_UPDATE_SHAREPOINT_RANGE','ZOHO_SHEET_SET_CONTENT_TO_RANGE','ZOHO_SHEET_SET_CONTENT_TO_CELL'])
// Expressions that transmit data to a remote source or start another application are out of scope.
// Standard local formulas (SUM, IF, COUNTIF, etc) remain reviewable. The provider validates the full expression.
const networkFormula=/(?:\b(?:WEBSERVICE|IMPORTDATA|IMPORTHTML|IMPORTXML|IMPORTRANGE|IMPORTFEED|HYPERLINK|RTD|IMAGE|CUBE\w*|GOOGLEFINANCE|STOCKHISTORY|DDE|CALL|REGISTER|EXEC|SQL\.REQUEST)\s*\(|\[[^\]]+\][^!]*!|\|[^!]+!)/i
export function spreadsheetInputErrors(tool:string,args:unknown):string[]{
 if(!documentedSheetWrites.has(tool))return []
 const errors:string[]=[];let cells=0
 if(tool==='AIRTABLE_CREATE_RECORDS'){const records=(args as Record<string,unknown>|undefined)?.records;if(!Array.isArray(records)||records.length!==1)errors.push('records: only one explicitly reviewed record can be created at a time')}
 const walk=(v:unknown,k='')=>{
   if(errors.length>=8)return
   if(typeof v==='string'){
     if(rangedWrites.has(tool)&&/^(range|range_address|address|cell|cell_address|rangeAddress|cellAddress)$/i.test(k)&&!boundedCellRange(v))errors.push(k+': use a bounded local A1 cell/range (at most 10,000 cells)')
     if(/^\s*[=+@-]/.test(v)&&networkFormula.test(v)&&!tool.startsWith('AIRTABLE_'))errors.push(k+': external-data or application-executing formulas are blocked')
     return
   }
   if(Array.isArray(v)){cells+=v.length;v.forEach(x=>walk(x,k));return}
   if(v&&typeof v==='object'){
     const obj=v as Record<string,unknown>
     if(rangedWrites.has(tool)&&tool!=='GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND'){
       const raw=['range','address','range_address','rangeAddress','cell','cell_address','cellAddress'].map(key=>obj[key]).find(x=>typeof x==='string')
       const size=typeof raw==='string'?rangeSize(raw):undefined
       if(size)for(const key of ['values','formulas','formulasR1C1','formulasLocal']){
         const grid=obj[key]
         if(Array.isArray(grid)&&grid.every(Array.isArray)){
           const columnMajor=obj.majorDimension==='COLUMNS'||obj.major_dimension==='COLUMNS'
           const height=columnMajor?size.cols:size.rows,width=columnMajor?size.rows:size.cols
           if(grid.length>height||grid.some(row=>row.length>width))errors.push(key+': grid would exceed the reviewed cell range')
         }
       }
     }
     for(const [key,x]of Object.entries(v))walk(x,key)
   }
 }
 walk(args)
 if(cells>10000)errors.push('Limit the operation to 10,000 cells or fewer.')
 return errors.slice(0,8)
}
export function spreadsheetToolGuidance(slug:string):string{
 return slug==='airtable'?' Use the returned base/table/record IDs and exact fields. Never invent schema or claim a bulk import succeeded.':' Read the actual workbook and destination range before editing; use bounded cell ranges and precise formulas, prefer literal values for imported text; do not infer data or claim a local upload/import.'
}
