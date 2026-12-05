import { fileURLToPath,pathToFileURL } from 'node:url';
import { createDesignImportServer } from './design-import-server';
export async function startDesignImportServer(port=7412,staticRoot=fileURLToPath(new URL('../ui/dist-import',import.meta.url))){
 if(!Number.isInteger(port)||port<0||port>65535)throw new Error('端口必须是0..65535整数');
 const server=createDesignImportServer(staticRoot);
 await new Promise<void>((yes,no)=>{server.once('error',no);server.listen(port,'127.0.0.1',()=>{server.removeListener('error',no);yes();});});
 const address=server.address();if(!address||typeof address==='string')throw new Error('无效监听地址');
 const url=`http://127.0.0.1:${address.port}/`;console.log(`设计文件导入工作台：${url}（仅本机，几何核对原型）`);return {server,url};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const raw=process.argv.indexOf('--port');const port=raw>=0?Number(process.argv[raw+1]):7412;
 startDesignImportServer(port).catch(e=>{console.error(e instanceof Error?e.message:String(e));process.exitCode=1;});
}
