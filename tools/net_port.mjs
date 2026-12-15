/**
 * 端口选择：Windows 上 Hyper-V / WSL / 某些服务会临时"保留"成段端口
 * （`netsh int ipv4 show excludedportrange protocol=tcp`），落在保留段里的端口
 * bind 会直接 EACCES——浏览器因此永远起不来 CDP，表现是"页面永远不 ready"或
 * "timeout waiting for http://127.0.0.1:9333/json/version"，看起来像测试挂了，
 * 其实是环境。所以调试端口不要写死，扫一段能 bind 的再用。
 */
import net from "node:net";

/** 这个端口现在能不能在本机 bind（占用和保留段都返回 false）。 */
export function canBind(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const server = net.createServer();
    const done = (ok) => {
      server.removeAllListeners();
      resolve(ok);
    };
    server.once("error", () => done(false));
    server.once("listening", () => server.close(() => done(true)));
    server.listen(port, host);
  });
}

/**
 * 从 preferred 开始往上扫，返回第一个能 bind 的端口。
 * 扫不到就抛错，并把排查命令写进消息里，不要让它变成超时。
 */
export async function pickPort(preferred, span = 200) {
  const start = Math.max(1024, Math.min(65000, Number(preferred) || 9333));
  for (let port = start; port < start + span; port++) {
    if (await canBind(port)) return port;
  }
  throw new Error(
    `no bindable TCP port in ${start}..${start + span - 1}; check ` +
      `"netsh int ipv4 show excludedportrange protocol=tcp"`
  );
}
