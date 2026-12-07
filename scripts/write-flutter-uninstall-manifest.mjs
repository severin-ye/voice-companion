import fs from 'node:fs';
import path from 'node:path';
const root=path.resolve(process.argv[2]);
const lines=[],directories=[];
function quoted(relative){return relative.replaceAll('$',()=> '$$').replaceAll('"','$\\"').replaceAll('/','\\');}
function walk(directory){
  for(const item of fs.readdirSync(directory,{withFileTypes:true})){
    const full=path.join(directory,item.name),relative=path.relative(root,full);
    if(relative.startsWith('..')||path.isAbsolute(relative))throw new Error('Payload outside root');
    if(item.isDirectory()){walk(full);directories.push(relative);}
    else if(item.isFile())lines.push(`Delete "$INSTDIR\\${quoted(relative)}"`);
    else throw new Error('Unexpected non-file payload');
  }
}
walk(root);
for(const directory of directories)lines.push(`RMDir "$INSTDIR\\${quoted(directory)}"`);
fs.writeFileSync(process.argv[3],lines.join('\n')+'\n');
console.log(`Uninstall manifest: ${lines.length} exact file/empty-directory entries, no recursive removals.`);
