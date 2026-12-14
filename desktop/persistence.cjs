const fs=require('node:fs');
const path=require('node:path');
const {randomBytes}=require('node:crypto');

function writePrivateJson(filename,value,{platform=process.platform,io=fs}={}){
  const payload=JSON.stringify(value,null,2);
  const directory=path.dirname(filename);
  io.mkdirSync(directory,{recursive:true,mode:0o700});
  const temporary=path.join(directory,`.sidecar-${randomBytes(16).toString('hex')}.tmp`);
  const fd=io.openSync(temporary,'wx',0o600);
  try{
    try{io.writeFileSync(fd,payload);}finally{io.closeSync(fd);}
    try{io.renameSync(temporary,filename);}
    catch(error){
      if(platform!=='win32'||error.code!=='EXDEV')throw error;
      // On redirected Windows profiles, even a same-directory rename can fail.
      const existing=io.lstatSync(filename,{throwIfNoEntry:false});
      if(!existing){
        io.copyFileSync(temporary,filename,fs.constants.COPYFILE_EXCL);
      }else{
        if(!existing.isFile())throw error;
        const backup=temporary+'.backup';
        io.copyFileSync(filename,backup,fs.constants.COPYFILE_EXCL);
        let keepBackup=false;
        try{io.copyFileSync(temporary,filename);}
        catch(copyError){
          try{io.copyFileSync(backup,filename);}
          catch{keepBackup=true;}
          throw copyError;
        }finally{
          if(!keepBackup)io.rmSync(backup,{force:true});
        }
      }
    }
  }finally{
    io.rmSync(temporary,{force:true});
  }
}

module.exports={writePrivateJson};
