export function importFixtures(month) {
  const date = month + '-05'
  return [
    {
      source: 'csv',
      fileName: 'synthetic-csv.csv',
      content: `date,amount,type,note,id
${date},-1.25,expense,"Fixture, CSV",shared-key
${date},-1.25,expense,Same key again,shared-key
2026-02-30,-2,expense,Invalid date,invalid-key`
    },
    {
      source: 'wechat',
      fileName: 'synthetic-wechat.csv',
      content: `微信支付账单明细
导出说明：合成样本
----------------------微信支付账单明细列表--------------------
交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注
${date} 12:00:00,商户消费,样本商户,微信样本,支出,¥2.50,零钱,支付成功,shared-key,merchant-key,
${date} 13:00:00,零钱提现,/,/,不计收支,¥9.00,零钱,提现成功,excluded-key,/,/`
    },
    {
      source: 'alipay',
      fileName: 'synthetic-alipay.csv',
      content: `支付宝交易明细
导出说明：合成样本
----------------------交易记录明细列表--------------------
交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注
${date} 12:00:00,日用,样本商户,支付宝样本,支出,3.75,余额,交易成功,shared-key,merchant-key,
${date} 13:00:00,收入,样本付款方,支付宝收入样本,收入,10.00,余额,交易成功,income-key,/,/
------------------------------------------------------------
共2笔`.replaceAll('\n', '\r\n')
    }
  ]
}
