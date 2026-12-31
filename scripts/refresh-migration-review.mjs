import {readFileSync,readdirSync,writeFileSync} from 'node:fs'
const path='supabase/migrations/'
const files=readdirSync(path).filter(f=>f.endsWith('.sql')).sort()
const line='-- ========================================\n'
writeFileSync('all-migrations-review.txt',files.map(f=>'\n'+line+'-- MIGRATION: '+f+'\n'+line+readFileSync(path+f,'utf8')+'\n').join(''))
writeFileSync('migration-inventory.txt',files.map(f=>f.slice(0,4)+'  '+f+'  '+readFileSync(path+f).length+' bytes').join('\n')+'\n')
