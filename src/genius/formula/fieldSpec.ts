import type { FormulaSpec } from './ast'
import { parseExpression } from './parser'

/** Compatibility for older Genius fields that persisted expression/resultType but not formulaSpec.
 * Converts only known legacy result types; never evaluates untrusted JavaScript or uses a model. */
export function storedGeniusFormula(field:{id:string;expression?:unknown;resultType?:unknown;currency?:unknown}):FormulaSpec|undefined {
  if(typeof field.expression!=='string'||!field.expression.trim())return
  const resultType=field.resultType==='currency'?'money':field.resultType==='text'?'text':field.resultType==='boolean'?'boolean':field.resultType==='date'?'date':field.resultType==='number'||field.resultType===undefined?'decimal':undefined
  if(!resultType)return
  const currency=typeof field.currency==='string'&&/^[A-Z]{3}$/.test(field.currency)?field.currency:undefined
  return {id:field.id,expression:field.expression,ast:parseExpression(field.expression),resultType,precision:['decimal','money'].includes(resultType)?2:0,rounding:'half_up',nullBehavior:'null',divByZero:'null',...(currency?{currency}:{})}
}
