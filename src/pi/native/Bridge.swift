import AppKit
import Security
import Darwin

// The packaged helper accepts a single request from the enclosing, identically signed Friend host.
// Do not grant a standalone CLI the privileges of the installed helper.
private func leaf(_ url:URL) -> Data? {
    var code:SecStaticCode?
    guard SecStaticCodeCreateWithPath(url as CFURL,[],&code)==errSecSuccess,let code=code else {return nil}
    var info:CFDictionary?
    guard SecCodeCopySigningInformation(code,SecCSFlags(rawValue:kSecCSSigningInformation),&info)==errSecSuccess,
          let items=(info as NSDictionary?)?[kSecCodeInfoCertificates] as? [SecCertificate],let cert=items.first else {return nil}
    return SecCertificateCopyData(cert) as Data
}

final class FriendBridge {
    private let socketFD:Int32
    let hostPid: pid_t
    init?(){
        let env=ProcessInfo.processInfo.environment
        guard let path=env["FRIEND_CU_SOCKET"],path.hasPrefix("/tmp/friend-cu-"),path.utf8.count<100,
              let token=env["FRIEND_CU_TOKEN"],UUID(uuidString:token) != nil else {return nil}
        var address=sockaddr_un()
        address.sun_family=sa_family_t(AF_UNIX)
        address.sun_len=UInt8(MemoryLayout<sockaddr_un>.size)
        _=withUnsafeMutableBytes(of:&address.sun_path){dest in path.withCString { memcpy(dest.baseAddress!,$0,path.utf8.count+1) }}
        let fd=socket(AF_UNIX,SOCK_STREAM,0)
        guard fd>=0 else {return nil}
        var accepted=false
        defer { if !accepted {close(fd)} }
        let ok=withUnsafePointer(to:&address){ ptr in ptr.withMemoryRebound(to:sockaddr.self,capacity:1){connect(fd,$0,socklen_t(MemoryLayout<sockaddr_un>.size))}}
        var pid:pid_t=0
        var len=socklen_t(MemoryLayout<pid_t>.size)
        let bundle=Bundle.main.bundleURL
        let suffix = ".computer-use"
        guard let helperID = Bundle.main.bundleIdentifier, helperID.hasSuffix(suffix) else {return nil}
        let hostID = String(helperID.dropLast(suffix.count))
        var hostURL=bundle
        for _ in 0..<5 {hostURL.deleteLastPathComponent()}
        guard ok==0,getsockopt(fd,SOL_LOCAL,LOCAL_PEERPID,&pid,&len)==0,
              let host=NSRunningApplication(processIdentifier:pid),host.bundleIdentifier==hostID,
              host.bundleURL?.resolvingSymlinksInPath().path==hostURL.resolvingSymlinksInPath().path,
              let cert=leaf(hostURL),leaf(bundle)==cert else {return nil}
        signal(SIGPIPE,SIG_IGN)
        socketFD=fd
        hostPid=pid
        accepted=true
        let pipe=FileHandle(fileDescriptor:fd,closeOnDealloc:false)
        pipe.write(Data((token+"\n").utf8))
    }
    deinit {close(socketFD)}
    func request()->Data? {
        var body=Data()
        var buffer=[UInt8](repeating:0,count:8192)
        while body.count<1048576 {
            let count=read(socketFD,&buffer,buffer.count)
            if count<=0 {return nil}
            body.append(contentsOf:buffer.prefix(count))
            if body.last==10 {return body}
        }
        return nil
    }
    var connected:Bool {
        var byte:UInt8=0
        let n=recv(socketFD,&byte,1,MSG_PEEK|MSG_DONTWAIT)
        return n<0 && (errno==EWOULDBLOCK || errno==EAGAIN)
    }
    func reply(_ data:Data){
        if connected {try? FileHandle(fileDescriptor:socketFD,closeOnDealloc:false).write(contentsOf:data)}
    }
}
