(() => {
    // 极验官方 v3 初始化脚本
    const GT_SCRIPT_URL = 'https://static.geetest.com/static/tools/gt.js';
    const $status = document.getElementById('status');
    const $cancelBtn = document.getElementById('cancelBtn');
    let submitted = false;

    function setStatus(text, isError = false) {
        $status.textContent = text;
        $status.classList.toggle('error', isError);
    }

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = src;
            script.onload = resolve;
            script.onerror = () => reject(new Error('验证码组件加载失败，请检查网络后重试'));
            document.head.appendChild(script);
        });
    }

    $cancelBtn.addEventListener('click', () => {
        window.gaiaCaptcha.cancel();
    });

    function handleCaptcha(captchaObj) {
        captchaObj.appendTo('#captcha');
        captchaObj.onReady(() => {
            setStatus('请点击上方按钮完成验证');
        });
        captchaObj.onSuccess(() => {
            const result = captchaObj.getValidate();
            if (!result || submitted) return;
            submitted = true;
            $cancelBtn.disabled = true;
            setStatus('验证完成，正在提交…');
            window.gaiaCaptcha.submit({
                validate: result.geetest_validate,
                seccode: result.geetest_seccode,
            });
        });
        captchaObj.onError((error) => {
            setStatus(`验证码出错：${error?.msg || error?.error_code || '未知错误'}`, true);
        });
    }

    async function start() {
        const challenge = await window.gaiaCaptcha.getChallenge();
        if (!challenge) {
            throw new Error('本次验证已结束，请关闭窗口');
        }
        await loadScript(GT_SCRIPT_URL);
        if (typeof window.initGeetest !== 'function') {
            throw new Error('验证码组件加载失败，请检查网络后重试');
        }
        window.initGeetest({
            gt: challenge.gt,
            challenge: challenge.challenge,
            offline: false,
            new_captcha: true,
            product: 'popup',
            width: '300px',
            https: true,
        }, handleCaptcha);
    }

    start().catch((error) => {
        setStatus(error.message, true);
    });
})();
