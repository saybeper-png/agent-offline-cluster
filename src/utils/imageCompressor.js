export async function compressImageFileToInline(file, maxSide = 1280, quality = 0.78) {
  if (!file || !file.type || !file.type.startsWith('image/')) {
    throw new Error('Выбранный файл не является изображением');
  }

  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Не удалось прочитать изображение'));
    reader.readAsDataURL(file);
  });

  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Не удалось декодировать изображение'));
    el.src = dataUrl;
  });

  let width = img.naturalWidth || img.width;
  let height = img.naturalHeight || img.height;

  if (width > maxSide || height > maxSide) {
    if (width >= height) {
      height = Math.round((height * maxSide) / width);
      width = maxSide;
    } else {
      width = Math.round((width * maxSide) / height);
      height = maxSide;
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  let outUrl = canvas.toDataURL('image/jpeg', quality);
  let base64 = outUrl.split(',')[1] || '';

  // Extra pass if still larger than ~380KB base64
  if (base64.length > 380000) {
    outUrl = canvas.toDataURL('image/jpeg', 0.55);
    base64 = outUrl.split(',')[1] || '';
  }

  if (base64.length > 440000) {
    throw new Error('Изображение слишком велико даже после сжатия (лимит 440 КБ).');
  }

  return {
    mimeType: 'image/jpeg',
    data: base64,
    previewUrl: outUrl,
    name: file.name || 'screenshot.jpg',
    approxKb: Math.round((base64.length * 0.75) / 1024)
  };
}