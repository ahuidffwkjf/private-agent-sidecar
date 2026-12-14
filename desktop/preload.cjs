const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('connectionSettings',{
  read:()=>ipcRenderer.invoke('connection:read'),
  login:code=>ipcRenderer.invoke('connection:login',code),
  application:action=>ipcRenderer.invoke('connection:application',action),
  exportEnrollment:()=>ipcRenderer.invoke('connection:enrollment'),
  importAccess:()=>ipcRenderer.invoke('connection:import'),
  save:value=>ipcRenderer.invoke('connection:save',value)
});
