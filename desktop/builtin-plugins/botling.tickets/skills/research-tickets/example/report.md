## 結論 {#s1}

**1e-4 最好，但後段已經過擬合，應該在最低點停下；3e-4 中途發散。**

<render file="cards/val-loss.html"/>

## 3e-4 為什麼發散 {#s2}

不是一下子爆掉：梯度在 loss 還在下降時就開始變大，幾百步後 loss 才跟著壞掉。1e-4 的梯度一直平穩。

<render file="cards/before-divergence.html"/>

**下一步：** 3e-4 加上梯度裁剪重跑一次。發散之前它的 val loss 一度低於 2e-4，可能比 1e-4 更快到同樣的水準。
