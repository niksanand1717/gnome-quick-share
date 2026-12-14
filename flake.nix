{
  description = "Quick Share daemon for GNOME Quick Share extension";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      supportedSystems = [ "x86_64-linux" "aarch64-linux" ];
      forAllSystems = nixpkgs.lib.genAttrs supportedSystems;
    in
    {
      packages = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.rustPlatform.buildRustPackage {
            pname = "quickshare-daemon";
            version = "0.1.0";

            src = ./daemon-src;

            cargoLock = {
              lockFile = ./daemon-src/Cargo.lock;
              outputHashes = {
                "mdns-sd-0.10.4" = "sha256-y8pHtG7JCJvmWCDlWuJWJDbCGOheD4PN+WmOxnakbE4=";
                "rqs_lib-0.11.5" = "sha256-5nd4ISIavd1GptjhuPoG+zN3iHTTmlc+uO695RnvkCs=";
                "sys_metrics-0.2.7" = "sha256-hCialGTBTA7QdiqlTV6sBdiXpgDEB+96IWLFV2M+36o=";
              };
            };

            nativeBuildInputs = [
              pkgs.pkg-config
              pkgs.protobuf
            ];

            buildInputs = [
              pkgs.dbus
              pkgs.openssl
            ];
          };
        });

      devShells = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            nativeBuildInputs = [
              pkgs.cargo
              pkgs.rustc
              pkgs.pkg-config
              pkgs.protobuf
            ];
            buildInputs = [
              pkgs.dbus
              pkgs.openssl
            ];
          };
        });
    };
}
