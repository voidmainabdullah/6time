// Frozen pre-upgrade baseline for independently authored benchmark cases.
export function baselineRelevance(tool: string, message: string, description = '') {
  if(message.toUpperCase().split(/[^A-Z0-9_]/).includes(tool))return 10000
  const words = new Set(
    message
      .toLowerCase()
      .match(/[a-z0-9]+/g)
      ?.map((x) => x.replace(/s$/, '')),
  )
  if (words.has('find') || words.has('show')) for (const word of ['search', 'list', 'get', 'fetch']) words.add(word)
  if (words.has('add')) words.add('create')
  if (words.has('change') || words.has('edit') || words.has('modify')) words.add('update')
  // changing something needs the record found first
  if (words.has('update')) for (const word of ['search', 'get', 'read']) words.add(word)
  if (words.has('bhejo') || words.has('bhejna')) words.add('send')
  if (words.has('dikhao') || words.has('parho') || words.has('dekho')) for (const word of ['list','get','read','fetch','search']) words.add(word)
  if (words.has('email') || words.has('mail') || words.has('inbox')) for (const word of ['message','mail','email']) words.add(word)
  if (words.has('reply') || words.has('jawab')) words.add('thread')
  if (words.has('contact')) words.add('people')
  if (words.has('available')||words.has('availability')||words.has('free')) for (const word of ['slot','availability','available','busy']) words.add(word)
  if (words.has('schedule')||words.has('book')||words.has('appointment')) for (const word of ['booking','appointment','event','meeting']) words.add(word)
  if (words.has('meeting')||words.has('conference')||words.has('meet')) for(const word of ['meeting','conference','space','meet']) words.add(word)
  if (words.has('deal')) {
    words.add('opportunity')
    words.add('opportunitie')
  }
  const stop = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'my', 'me', 'in', 'to', 'of', 'a', 'an', 'is', 'on'])
  // what the tool says it does counts too, so a tool whose name does not repeat the person's words can still be found
  const said = new Set(
    (description.toLowerCase().match(/[a-z0-9]+/g) ?? []).slice(0, 60).map((x) => x.replace(/s$/, '')),
  )
  const overlap = [...words].filter((w) => w.length > 2 && !stop.has(w) && said.has(w)).length
  return (
    tool
      .toLowerCase()
      .split('_')
      .reduce((score, w) => score + (words.has(w.replace(/s$/, '')) ? 10 : 0), 0) +
    overlap * 2 -
    tool.length / 200
  )
}

