// The installed page has connect-src 'none'. Open the plugin's declared
// service inside this same sandbox, through Magpie's proxy on the web.
(() => {
  const message = document.getElementById('message');
  const retry = document.getElementById('retry');
  let english = false;
  let timer;
  function failed() {
    message.textContent = english ? 'Could not open the settings service. Check Magpie and try again.' :
      '设置服务暂时不可用，请确认 Magpie 已启动后重试。';
    retry.textContent = english ? 'Try again' : '重试';
    retry.hidden = false;
  }
  async function openSettings() {
    clearTimeout(timer);
    retry.hidden = true;
    timer = setTimeout(failed, 7000);
    try {
      const theme = await magpie.ready;
      english = !theme.lang?.startsWith('zh');
      message.textContent = english ? 'Loading providers…' : '正在读取 Magpie 供应商…';
      const { pagePort = 34861 } = await magpie.options.get();
      const port = Number(pagePort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
      location.replace(magpie.service || 'http://127.0.0.1:' + port + '/');
    } catch {
      clearTimeout(timer);
      failed();
    }
  }
  retry.addEventListener('click', openSettings);
  openSettings();
})();
