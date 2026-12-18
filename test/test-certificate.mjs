// Short-lived localhost certificate. No key material is checked in or installed in a trust store.
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function windowsCertificate() {
  const command = `
    $ErrorActionPreference = 'Stop'
    $key = [System.Security.Cryptography.RSA]::Create(2048)
    $req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
      'CN=localhost',$key,[System.Security.Cryptography.HashAlgorithmName]::SHA256,
      [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $names = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
    $names.AddDnsName('localhost')
    $req.CertificateExtensions.Add($names.Build())
    $now = [DateTimeOffset]::UtcNow
    $cert = $req.CreateSelfSigned($now.AddMinutes(-5), $now.AddDays(1))
    [Convert]::ToBase64String($cert.RawData)
    [Convert]::ToBase64String($cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx))
  `
  const [der,pfx] = execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],
    {encoding:'ascii', windowsHide:true}).trim().split(/\r?\n/)
  return {cert:'-----BEGIN CERTIFICATE-----\n'+der.match(/.{1,64}/g).join('\n')+'\n-----END CERTIFICATE-----\n',
    options:{pfx:Buffer.from(pfx,'base64'),passphrase:''}}
}

function opensslCertificate() {
  const { privateKey } = generateKeyPairSync('rsa',{modulusLength:2048})
  const key = privateKey.export({type:'pkcs8',format:'pem'})
  const cert = execFileSync('openssl',['req','-x509','-new','-key','/dev/stdin','-days','1',
    '-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost'],{input:key})
  return {cert,options:{key,cert}}
}

export function localCertificate(t) {
  const {cert,options} = process.platform === 'win32' ? windowsCertificate() : opensslCertificate()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'frp-test-ca-'))
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}))
  const certPath = path.join(dir,'localhost.pem')
  fs.writeFileSync(certPath,cert)
  return {certPath,options}
}
