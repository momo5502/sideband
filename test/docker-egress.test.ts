import test from "node:test";
import assert from "node:assert/strict";
import { createServer, connect, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { ContainerProxy, DockerEgress, egressDomains, egressHostAllowed, publicAddress, clientHelloHost } from "../src/docker-egress.js";
import { testTimeout } from "./waits.js";
function clientHello(host:string,ech=false):Buffer{
  const name=Buffer.from(host),sni=Buffer.alloc(5+name.length);sni.writeUInt16BE(name.length+3,0);sni[2]=0;sni.writeUInt16BE(name.length,3);name.copy(sni,5);
  const extension=Buffer.alloc(4+sni.length+(ech?4:0));extension.writeUInt16BE(0,0);extension.writeUInt16BE(sni.length,2);sni.copy(extension,4);if(ech)extension.writeUInt16BE(0xfe0d,4+sni.length);
  const body=Buffer.concat([Buffer.from([3,3]),Buffer.alloc(32),Buffer.from([0,0,2,0x13,1,1,0]),Buffer.from([extension.length>>8,extension.length&255]),extension]);
  const handshake=Buffer.alloc(4);handshake[0]=1;handshake.writeUIntBE(body.length,1,3);const header=Buffer.from([22,3,1,0,0]);header.writeUInt16BE(handshake.length+body.length,3);return Buffer.concat([header,handshake,body]);
}
test("HTTPS tunnels require the declared SNI and reject missing/encrypted/oversized ClientHello",()=>{
  const hello=clientHello("api.anthropic.com");assert.equal(clientHelloHost(hello),"api.anthropic.com");assert.equal(clientHelloHost(hello.subarray(0,12)),undefined);
  assert.throws(()=>clientHelloHost(clientHello("api.anthropic.com",true)),/Encrypted/);assert.throws(()=>clientHelloHost(Buffer.alloc(65537)),/limit/);assert.throws(()=>clientHelloHost(Buffer.from("GET / HTTP/1.1\r\n")),/TLS/);
});

test("review egress accepts exact and wildcard hostnames and excludes host, LAN, metadata, mapped and transition addresses",()=>{
  for(const address of ["127.0.0.1","10.0.0.1","172.17.0.1","192.168.65.254","169.254.169.254","100.64.0.1","0.0.0.0","224.0.0.1","::1","fc00::1","fe80::1","::ffff:127.0.0.1","2001:db8::1","2002:7f00:1::1","2001::1"])assert.equal(publicAddress(address),false,address);
  for(const address of ["1.1.1.1","8.8.8.8","2606:4700:4700::1111"])assert.equal(publicAddress(address),true,address);
  for(const hosts of [["*"],["*.com"],["*.*.com"],["api.*.com"],["*microsoft.com"],["*.127.0.0.1"],["*.microsoft.com."],["127.0.0.1"],["api.github.com:443"],["user@github.com"],["github.com\n"],["*.microsoft.com\n"],["*."+"a".repeat(64)+".com"],[]])assert.throws(()=>egressDomains(hosts));
  assert.deepEqual(egressDomains(["api.GitHub.com","api.github.com","*.Windows.NET"]),["api.github.com","*.windows.net"]);
  const rules=egressDomains(["api.github.com","*.microsoft.com","*.windows.net"]);
  for(const host of ["api.github.com","download.microsoft.com","A.B.MICROSOFT.COM","symbols.blob.core.windows.net"])assert.equal(egressHostAllowed(host,rules),true,host);
  for(const host of ["*.windows.net","https://a.microsoft.com","-a.microsoft.com","a-.microsoft.com","microsoft.com","windows.net","github.com","evil-microsoft.com","download.microsoft.com.attacker.test","badwindows.net","a..microsoft.com",".microsoft.com","a.microsoft.com.","a.microsoft.com:443","a.microsoft.com\0","127.0.0.1"])assert.equal(egressHostAllowed(host,rules),false,host);
});

test("a mismatched TLS name sends no bytes upstream, and a cancelled pending dial cannot reopen",async()=>{
  const sockets=new Set<Socket>(),upstream=createServer(socket=>{sockets.add(socket);socket.once("close",()=>sockets.delete(socket));socket.on("data",()=>{received++;});});let received=0;
  await new Promise<void>(resolve=>upstream.listen(0,"127.0.0.1",resolve));const port=(upstream.address() as {port:number}).port;
  const dial=async()=>{const socket=connect(port,"127.0.0.1");await new Promise<void>((done,fail)=>{socket.once("connect",done);socket.once("error",fail);});return socket;};
  const frames:any[]=[],host=new DockerEgress(["*.microsoft.com"],packet=>frames.push(packet),dial);
  let release!:(socket:Socket)=>void;const pending=new DockerEgress(["api.anthropic.com"],packet=>frames.push(packet),()=>new Promise(done=>{release=done;}));
  try{
    const id=randomUUID();await host.receive({type:"net.open",id,host:"download.microsoft.com"});
    const closed=new Promise<void>(done=>{const check=setInterval(()=>{if(frames.some(frame=>frame.type==="net.close"&&frame.id===id)){clearInterval(check);done();}},5);});
    await host.receive({type:"net.data",id,data:clientHello("other.microsoft.com").toString("base64")});await closed;assert.equal(received,0,"even two allowed subdomains must use the exact requested SNI");
    const other=randomUUID(),opening=pending.receive({type:"net.open",id:other,host:"api.anthropic.com"});await pending.receive({type:"net.close",id:other});
    const socket=await dial();release(socket);await opening;assert.equal(socket.destroyed,true);assert.ok(!frames.some(frame=>frame.type==="net.ready"&&frame.id===other));
  }finally{host.close();pending.close();for(const socket of sockets)socket.destroy();await new Promise<void>(done=>upstream.close(()=>done()));}
});

test("container CONNECT tunnel carries bounded bidirectional streams and never dials an unlisted host",{timeout:testTimeout(15000)},async()=>{
  const sockets=new Set<Socket>(),upstream=createServer(socket=>{sockets.add(socket);socket.on("data",data=>socket.write(data));socket.once("close",()=>sockets.delete(socket));});
  await new Promise<void>(resolve=>upstream.listen(0,"127.0.0.1",resolve));
  const port=(upstream.address() as {port:number}).port;
  let dialed=0,host:DockerEgress,proxy:ContainerProxy;
  const hostSend=(packet:object)=>queueMicrotask(()=>proxy.receive(JSON.parse(JSON.stringify(packet))));
  const proxySend=(packet:object)=>queueMicrotask(()=>{void host.receive(JSON.parse(JSON.stringify(packet)));});
  host=new DockerEgress(["*.windows.net"],hostSend,async()=>{dialed++;const socket=connect(port,"127.0.0.1");await new Promise<void>((resolve,reject)=>{socket.once("connect",resolve);socket.once("error",reject);});return socket;});
  proxy=new ContainerProxy(proxySend);const proxyPort=await proxy.start();
  const client=connect(proxyPort,"127.0.0.1"),payload=Buffer.concat([clientHello("symbols.blob.core.windows.net"),Buffer.alloc(2*1024*1024,0x5a)]);
  try{
    await host.receive({type:"net.open",id:randomUUID(),host:"host.docker.internal"});assert.equal(dialed,0);
    await host.receive({type:"net.open",id:randomUUID(),host:"windows.net"});assert.equal(dialed,0);
    let response=Buffer.alloc(0),accepted=false;
    await new Promise<void>((resolve,reject)=>{
      client.on("error",reject);client.on("data",chunk=>{
        response=Buffer.concat([response,chunk]);
        if(!accepted){const end=response.indexOf("\r\n\r\n");if(end<0)return;assert.match(response.subarray(0,end).toString(),/^HTTP\/1.1 200/);response=response.subarray(end+4);accepted=true;client.write(payload);}
        if(response.length>=payload.length){assert.deepEqual(response,payload);resolve();}
      });
      client.write("CONNECT Symbols.Blob.Core.Windows.NET:443 HTTP/1.1\r\nHost: Symbols.Blob.Core.Windows.NET:443\r\n\r\n");
    });
    assert.equal(dialed,1);
  }finally{client.destroy();host.close();await proxy.close();for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>upstream.close(()=>resolve()));}
});
