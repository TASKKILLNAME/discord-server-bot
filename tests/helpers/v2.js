'use strict';

// Components V2 메시지(payload 또는 받은 메시지)에서 글자·버튼·개수를 뽑는 테스트 도우미
function nodes(payload) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type) out.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object' && value.type) walk(value);
    }
  };
  (payload.components || []).forEach((c) => walk(typeof c?.toJSON === 'function' ? c.toJSON() : c));
  return out;
}

const texts = (payload) => nodes(payload).filter((n) => n.type === 10).map((n) => n.content);
const buttons = (payload) => nodes(payload).filter((n) => n.type === 2);
const textLength = (payload) => texts(payload).reduce((sum, t) => sum + t.length, 0);

module.exports = { nodes, texts, buttons, textLength };
