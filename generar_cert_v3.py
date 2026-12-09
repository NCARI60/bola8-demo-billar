import datetime
import ipaddress
import socket
import subprocess
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

BASE_DIR = Path(__file__).resolve().parent


def get_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def main():
    ip = get_ip()
    now = datetime.datetime.now(datetime.timezone.utc)

    # 1. Generar Autoridad Certificadora Raíz Local (Root CA)
    ca_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    ca_name = x509.Name([
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "BOLA 8 PRO"),
        x509.NameAttribute(NameOID.COMMON_NAME, "BOLA 8 PRO Local Root CA"),
    ])
    ca_ski = x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key())
    ca_cert = (
        x509.CertificateBuilder()
        .subject_name(ca_name)
        .issuer_name(ca_name)
        .public_key(ca_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=3650))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=True,
                crl_sign=True,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(ca_ski, critical=False)
        .sign(ca_key, hashes.SHA256())
    )

    ca_crt_path = BASE_DIR / "BOLA8_Root_CA.crt"
    ca_crt_path.write_bytes(ca_cert.public_bytes(serialization.Encoding.PEM))

    # 2. Generar Certificado del Servidor firmado por BOLA 8 PRO Local Root CA
    srv_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    srv_name = x509.Name([
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "BOLA 8 PRO"),
        x509.NameAttribute(NameOID.COMMON_NAME, ip if ip != "127.0.0.1" else "localhost"),
    ])
    san = [
        x509.DNSName("localhost"),
        x509.IPAddress(ipaddress.ip_address("127.0.0.1")),
    ]
    if ip != "127.0.0.1":
        san.append(x509.IPAddress(ipaddress.ip_address(ip)))

    srv_cert = (
        x509.CertificateBuilder()
        .subject_name(srv_name)
        .issuer_name(ca_name)
        .public_key(srv_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=825))  # <=825 días requerido por Chrome/macOS/Android
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=True,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .add_extension(x509.SubjectAlternativeName(san), critical=False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(ca_ski), critical=False)
        .sign(ca_key, hashes.SHA256())
    )

    (BASE_DIR / "key.pem").write_bytes(
        srv_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.TraditionalOpenSSL,
            serialization.NoEncryption(),
        )
    )
    # Fullchain: certificado servidor + Root CA
    fullchain = srv_cert.public_bytes(serialization.Encoding.PEM) + ca_cert.public_bytes(serialization.Encoding.PEM)
    (BASE_DIR / "cert.pem").write_bytes(fullchain)
    print(f"OK: Root CA (BOLA8_Root_CA.crt) y cert.pem firmados para localhost y {ip}")

    # 3. Instalar Root CA en el almacén de confianza del usuario actual en Windows
    try:
        res = subprocess.run(
            ["certutil", "-user", "-addstore", "-f", "Root", str(ca_crt_path)],
            capture_output=True,
            text=True,
            encoding="cp1252",
            errors="ignore",
            timeout=10,
        )
        if res.returncode == 0:
            print("OK: BOLA8_Root_CA.crt instalado en Entidades de Certificacion Raiz de Confianza (Windows).")
        else:
            print("AVISO certutil:", res.stdout, res.stderr)
    except Exception as exc:
        print("AVISO: No se pudo auto-instalar en Windows:", exc)


if __name__ == "__main__":
    main()
