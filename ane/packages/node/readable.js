const stream = new ReadableStream({
  start(controller) {
    controller.enqueue("a");
    controller.enqueue("b");
    controller.enqueue("c");
    controller.close();
  },
});

for await (const chunk of stream) {
  console.log(chunk);
}

// const bytes = new Uint8Array([240, 160, 174, 183]);
// const utfDecoder = new TextDecoder();
// console.log(utfDecoder.decode(bytes));

// "forêt" 的 UTF-8 字节：f o r ê(2字节) t
const bytes = Uint8Array.of(102, 111, 114, 195, 170, 116);
const decoder = new TextDecoderStream();
