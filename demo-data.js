export const demoBank = {
  schema: 'stxp-bank/v1', exportedAt: '2026-01-01T00:00:00.000Z', source: { name: '内置示例' },
  course: '示例课程', chapter: '第一章·基础练习', warnings: [], questions: [
    { type: 'single', rawType: '单选题', stem: '跨文化交际中，理解文化差异最重要的前提是什么？', options: [{key:'A',text:'以自己的文化标准评判他人'},{key:'B',text:'保持开放并观察具体语境'},{key:'C',text:'避免与不同文化背景的人交流'}], answer:['B'], explanation:'保持开放的态度并结合语境理解，有助于减少刻板印象。' },
    { type: 'multiple', rawType: '多选题', stem: '哪些因素可能影响跨文化交际？', options: [{key:'A',text:'价值观'},{key:'B',text:'语言习惯'},{key:'C',text:'非语言行为'},{key:'D',text:'以上都不会'}], answer:['A','B','C'], explanation:'价值观、语言和非语言行为都会影响交际过程。' },
    { type: 'judge', rawType: '判断题', stem: '同一个手势在不同文化中可能有不同含义。', options: [{key:'A',text:'正确'},{key:'B',text:'错误'}], answer:['A'], explanation:'非语言符号的含义具有文化差异。' },
    { type: 'fill', rawType: '填空题', stem: '与不同文化背景的人交流时，积极倾听并尝试理解对方的观点，体现了文化____。', options: [], answer:[['尊重','包容']], explanation:'尊重与包容是有效跨文化交际的重要态度。' },
    { type: 'essay', rawType: '主观题（自评）', stem: '请举例说明语境如何影响一句英语表达的理解。', options: [], answer:[], referenceAnswer:'答案因举例而异，请结合语境说明。', explanation:'关注说话者关系、场合、语气和共同背景。' }
  ]
};
