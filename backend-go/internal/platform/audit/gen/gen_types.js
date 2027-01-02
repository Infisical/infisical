const fs=require('fs');
const base='/home/ubuntu/repos/infisical/backend/src/domains/platform/audit-log-core/ce/models/';
const out='/home/ubuntu/repos/infisical/backend-go/internal/platform/audit/';
const pascal=k=>k.toLowerCase().split('_').map(s=>s[0].toUpperCase()+s.slice(1)).join('');
const src=fs.readFileSync(base+'event-type.ts','utf8');
function parseEnum(name){
  const m=src.match(new RegExp('export enum '+name+' \\{([\\s\\S]*?)\\n\\}'));
  return [...m[1].matchAll(/^\s*([A-Z0-9_a-z]+)\s*=\s*"([^"]+)"/gm)].map(x=>[x[1],x[2]]);
}
const ev=parseEnum('EventType');
let go='// Code generated from backend/src/domains/platform/audit-log-core/ce/models/event-type.ts; DO NOT EDIT.\n\npackage auditlog\n\n// EventType names what happened; it is the `eventType` stored on every audit log.\ntype EventType string\n\nconst (\n';
for(const [k,v] of ev) go+=`\tEventType${pascal(k)} EventType = "${v}"\n`;
go+=')\n\n// AllEventTypes lists every event type in catalog order.\nvar AllEventTypes = []EventType{\n';
for(const [k] of ev) go+=`\tEventType${pascal(k)},\n`;
go+='}\n';
fs.writeFileSync(out+'event_type_gen.go',go);
const cls=fs.readFileSync(base+'event-class.ts','utf8');
function list(name){const m=cls.match(new RegExp('const '+name+': readonly EventType\\[\\] = \\[([\\s\\S]*?)\\];'));return [...m[1].matchAll(/EventType\.([A-Z0-9_]+)/g)].map(x=>x[1]);}
let g2='// Code generated from backend/src/domains/platform/audit-log-core/ce/models/event-class.ts; DO NOT EDIT.\n\npackage auditlog\n\n';
for(const [n,gn] of [['AUTHENTICATION_EVENT_TYPES','authenticationEventTypes'],['AUTHORIZATION_EVENT_TYPES','authorizationEventTypes'],['EXPLICIT_MANAGEMENT_EVENT_TYPES','explicitManagementEventTypes'],['DATA_ACCESS_EVENT_TYPES','dataAccessEventTypes']]){
  g2+=`var ${gn} = []EventType{\n`;for(const k of list(n)) g2+=`\tEventType${pascal(k)},\n`;g2+='}\n\n';
}
fs.writeFileSync(out+'event_class_gen.go',g2);
console.log(ev.length);
