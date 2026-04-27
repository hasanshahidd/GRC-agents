# Nix package set for Replit. Installs Python 3.11 + Node 20 + the system
# libraries the OpenAI / Next.js stacks need.
{ pkgs }: {
  deps = [
    pkgs.python311
    pkgs.python311Packages.pip
    pkgs.nodejs_20
    pkgs.nodePackages.npm
    pkgs.bash
    pkgs.cacert
  ];
  env = {
    SSL_CERT_FILE = "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";
  };
}
