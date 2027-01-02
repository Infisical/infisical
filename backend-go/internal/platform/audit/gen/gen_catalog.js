const ts=require(process.env.TSLIB);
const fs=require('fs'),path=require('path');
const backend='/home/ubuntu/repos/infisical/backend';
const base=backend+'/src/domains/platform/audit-log-core/ce/models/';
const outDir='/home/ubuntu/repos/infisical/backend-go/internal/platform/audit/';
const entry=base+'catalog/index.ts';
const program=ts.createProgram([entry],{strict:true,paths:{'@app/*':[backend+'/src/*']},target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,skipLibCheck:true,noEmit:true,types:[]});
const ck=program.getTypeChecker();
const sf=program.getSourceFile(entry);
const enumSrc=fs.readFileSync(base+'event-type.ts','utf8');
const enumMap={};
for(const m of enumSrc.match(/export enum EventType \{([\s\S]*?)\n\}/)[1].matchAll(/^\s*([A-Z0-9_a-z]+)\s*=\s*"([^"]+)"/gm)) enumMap[m[2]]=m[1];
const pascalEnum=k=>k.toLowerCase().split('_').map(s=>s[0].toUpperCase()+s.slice(1)).join('');
const initialisms={id:'ID',ids:'IDs',url:'URL',urls:'URLs',ip:'IP',ips:'IPs',ttl:'TTL',api:'API',jwt:'JWT',uri:'URI',uris:'URIs',http:'HTTP',https:'HTTPS',ssh:'SSH',dns:'DNS',tls:'TLS',ca:'CA',sql:'SQL',json:'JSON',html:'HTML',acl:'ACL',uuid:'UUID',cidr:'CIDR'};
function goField(name){
  const parts=name.replace(/[^A-Za-z0-9]+/g,' ').replace(/([a-z0-9])([A-Z])/g,'$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g,'$1 $2').trim().split(/\s+/);
  let s=parts.map(p=>initialisms[p.toLowerCase()]||(p[0].toUpperCase()+p.slice(1))).join('');
  if(/^[0-9]/.test(s)) s='F'+s;
  return s||'Field';
}
const structs=new Map(); // name -> {fields:[{go,json,type,omit}], key}
const byKey=new Map();
const F=ts.TypeFlags;
function isNullish(t){return !!(t.flags&(F.Null|F.Undefined|F.Void));}
function objKey(t){return ck.typeToString(t,undefined,ts.TypeFormatFlags.NoTruncation|ts.TypeFormatFlags.InTypeAlias);}
function isPlainObject(t){
  if(!(t.flags&F.Object)) return false;
  if(ck.isArrayType(t)||ck.isTupleType(t)) return false;
  if(t.getCallSignatures().length) return false;
  if(t.getStringIndexType()||t.getNumberIndexType()) return false;
  const sym=t.getSymbol(); if(sym&&['Date','Buffer','Map','Set','Promise'].includes(sym.getName())) return false;
  return t.getProperties().length>0;
}
function scalar(t){
  if(t.flags&(F.String|F.StringLiteral|F.TemplateLiteral|F.StringMapping)) return 'string';
  if(t.flags&(F.Number|F.NumberLiteral)) return 'float64';
  if(t.flags&(F.Boolean|F.BooleanLiteral)) return 'bool';
  if(t.flags&(F.BigInt|F.BigIntLiteral)) return 'int64';
  if(t.flags&(F.EnumLiteral)) return (t.flags&F.NumberLiteral)?'float64':'string';
  return null;
}
// returns {type, nullable(pointerable)}
const intName=/(count|number|version|ttl|limit|uses|size|length|port|days|seconds|minutes|hours|interval|index|total|max|min|num|bits|depth|threshold|retries|attempts|offset|duration|period|lifetime|step)/i;
function goType(t,hint,depth,pname){
  const r=goType0(t,hint,depth); return r.replace(/float64$/,'int');
}
function goType0(t,hint,depth){
  if(depth>12) return 'any';
  if(t.flags&(F.Any|F.Unknown|F.Never)) return 'any';
  if(t.isUnion()){
    const parts=t.types.filter(x=>!isNullish(x));
    const nullable=parts.length!==t.types.length;
    if(parts.length===0) return 'any';
    let inner;
    const sc=parts.map(scalar);
    if(sc.every(x=>x&&x===sc[0])) inner=sc[0];
    else if(parts.length===1) inner=goType(parts[0],hint,depth+1);
    else inner='any';
    if(nullable&&inner!=='any'&&!inner.startsWith('[]')&&!inner.startsWith('map[')) return '*'+inner;
    return inner;
  }
  const s=scalar(t); if(s) return s;
  if(t.flags&F.Object){
    const sym=t.getSymbol();
    if(sym&&sym.getName()==='Date') return 'time.Time';
    if(ck.isArrayType(t)){const el=ck.getTypeArguments(t)[0]; if(t.aliasSymbol&&isPlainObject(el)&&!el.aliasSymbol) return '[]'+structFor(el,cleanAlias(t.aliasSymbol.getName())+'Item',depth+1,true); return '[]'+goType(el,hint+'Item',depth+1);}
    if(ck.isTupleType(t)) return '[]any';
    const si=t.getStringIndexType();
    if(si&&t.getProperties().length===0) return 'map[string]'+goType(si,hint+'Value',depth+1);
    if(isPlainObject(t)) return structFor(t,hint,depth+1);
  }
  if(t.isIntersection()){ const ap=ck.getApparentType(t); if(ap.getProperties().length&&!ap.getStringIndexType()) return structFor(t,hint,depth+1); }
  return 'any';
}
const cleanAlias=n=>n.replace(/^TAuditLog/,'').replace(/^T(?=[A-Z][a-z])/,'');
function structFor(t,hint,depth,shared){
  let key=objKey(t);
  let name=hint;
  const alias=t.aliasSymbol;
  if(alias&&/^T?[A-Z]/.test(alias.getName())&&!['Partial','Pick','Omit','Record','Required','Readonly'].includes(alias.getName())){
    name=cleanAlias(alias.getName()); shared=true;
  }
  key=name+'|'+key;
  if(shared&&byKey.has(key)) return byKey.get(key);
  let n=name,i=2; while(structs.has(n)) n=name+(i++);
  if(shared) byKey.set(key,n);
  const def={fields:[]}; structs.set(n,def);
  const used=new Set();
  for(const p of t.getProperties()){
    const pt=ck.getTypeOfSymbol(p);
    const optional=!!(p.flags&ts.SymbolFlags.Optional) || (pt.isUnion()&&pt.types.some(x=>x.flags&F.Undefined));
    let gt=goType(pt,n+goField(p.getName()),depth,p.getName());
    let omit=false;
    if(optional){
      omit=true;
      if(gt!=='any'&&!gt.startsWith('[]')&&!gt.startsWith('map[')&&!gt.startsWith('*')) gt='*'+gt;
    }
    let gf=goField(p.getName()); let j=2; const b=gf; while(used.has(gf)) gf=b+(j++); used.add(gf);
    def.fields.push({go:gf,json:p.getName(),type:gt,omit});
  }
  return n;
}
// collect events
let evSym=ck.getExportsOfModule(ck.getSymbolAtLocation(sf)).find(s=>s.getName()==='TAuditLogEvent'); if(evSym.flags&ts.SymbolFlags.Alias) evSym=ck.getAliasedSymbol(evSym);
const evType=ck.getDeclaredTypeOfSymbol(evSym);
const events=[];
const seen={};
for(const m of evType.types){
  const typeProp=ck.getTypeOfSymbol(m.getProperty('type'));
  const vals=(typeProp.isUnion()?typeProp.types:[typeProp]).map(x=>x.value);
  const mdSym=m.getProperty('metadata');
  let sname=(m.aliasSymbol||m.getSymbol()).getName();
  if(sname==='__type'||!sname) sname=pascalEnum(enumMap[vals[0]])+'Event';
  sname=sname.replace(/^T(?=[A-Z][a-z])/,'');
  if(!/Event$/.test(sname)) sname+='Event';
  const hint=sname+'Metadata';
  let gt='any';
  if(mdSym){
    const mt=ck.getTypeOfSymbol(mdSym);
    // force a dedicated struct per event even when shapes coincide
    if(isPlainObject(mt)||mt.isIntersection()){ const sv=mt.aliasSymbol; mt.aliasSymbol=undefined; gt=structFor(mt,hint,0,false); mt.aliasSymbol=sv; }
    else gt=goType(mt,hint,0);
  }
  for(const v of vals){ if(!enumMap[v]) throw new Error('unknown '+v); (seen[v]=seen[v]||[]).push(gt); }
  events.push({vals,gt,sname});
}
const missing=Object.keys(enumMap).filter(v=>!seen[v]);
const dup=Object.entries(seen).filter(([k,v])=>v.length>1);
console.error('events',events.length,'structs',structs.size,'missing',missing.length,missing.slice(0,20),'dup',dup.length,dup.slice(0,5));
let needTime=false;
let body='';
for(const [n,def] of structs){
  body+=`type ${n} struct {\n`;
  for(const f of def.fields){ if(f.type.includes('time.Time')) needTime=true; body+=`\t${f.go} ${f.type} \`json:"${f.json}${f.omit?',omitempty':''}"\`\n`; }
  body+='}\n\n';
}
const reg='';
const head='// Code generated from backend/src/domains/platform/audit-log-core/ce/models/catalog; DO NOT EDIT.\n\npackage auditlog\n\n'+(needTime?'import "time"\n\n':'');
fs.writeFileSync(outDir+'catalog_gen.go',head+body+reg);
