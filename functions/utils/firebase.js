'use strict';

const admin = require('firebase-admin');

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: "trustrecord-7ebd5",
      clientEmail: "firebase-adminsdk-fbsvc@trustrecord-7ebd5.iam.gserviceaccount.com",
      privateKey: `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCrtkO/wizwBriN
jmxeXDTqsIxlM3XTU3SackwlrOaSOiCskyvY5CKi/KlQlLLAzb2hZ+jYHl29DZ80
UJT8PPRgha+MWuhYQNo6UwAM65+Qf1V9vkwbZeP2XIpHplNpUGQSSVtoK43FFVNH
+kIxBLSUE9LW2yFoMQ3I83cjdIhCGp647xaBAt+nN7roTJbIdd0mJA2gqRPPVHJX
+M0qxOhIxLQl0yjOxJ1+9hX/rNa3S5xSucwMRZLskfXNejltc9aWd3TVT83H6qsI
Yr6UBKyxkzctkp3jtqVABu/B2a6cBdsP5XBuvWgfl7IWS2WSLr+2BdYTruGbJbpO
XmXsw8+5AgMBAAECggEABYz2QrAdsMKe26CTezdi1IVRfIH92I91kPqJ4Jvmtipf
3QRC4hd50Sf2ty6fWqEr9Jg9zCKrKA3VLCVAs6iqw6X+pzxXD2dFRqZhNYm2Vj7v
fgmVPzt7c37JT4ieYKSjH340kLj7s7e9QfHiiuAakEDVy3E48rvHNMw9+SzurKhP
CAEb31z45nMdxQA7/KRobKZtg5yrG8DyFuLRpS4fi1HSa4oZPVzS4K2p2IJpxzKp
KnoD6ezNBAhgJ8H1E1jzuyCeltxNtEQ3JA7sg+PDYw+MiWYSm6v1QYn+bEB1XO8u
0vRR99LjZOkpesW/VURqYcP8CkgTZbxZmQugGuSRSwKBgQDj62Okv+Cwqq6IOUHJ
XGCG1V1Wfn95RkH5wGPX3N7sYW+dELDTmDXUolyxRI8mk+P3uDs8+obNuMoRQKVk
qXnI6k7X3le0+LWkJ92ZIs67MZ+SkCe1Nf9NAomu9NzPCTGisSSGjRIEte44Qb2t
f53eQycvp16+/5gYN5dajkI9iwKBgQDA3hU3kr/om0HvqefxBknGFfHlWZsqtQ0s
TUa13QBM0CWxHDN1XH5xMR84mnUzuEmR+j0EK7MtRAwGIKpvtM7X8wysQOA5IC4H
gjJNKSgDZ8qbIqF3qddgRsOGvM8+Bex6VRGk7L5k8pEzRHwQSLuUZCSzUiMZv6eS
0LlAHRxYSwKBgQCMry5pcjr6MdDbqyQNa+T1NVyQ2DJNJG3zAKtggihkFlyzwaq0
YV7Q6ot2rFAESwNLVD/UivuMnoS0E4hD00ymFOMn4kmXHnHYavcg4FhlOeM6r5qj
AzqcSXW9Nc3aSd2Gg/t8xjUaDUaHGSVAo+ZJXIAirRgRo2k5gY7+SZNfswKBgAeE
IBuMUoJEGqu2WV2hOxrHHCgt98gQSjUhxdGsjShxLCbczHyUYDEVEvxnuI2NbwCL
WflhopfvAPD0MPAtgaoUxLepx5MyV9jfEArFwdNwJgsprFU3fzc3SsNjdEgcfvy9
d/SPbVQNx+7RimwwCW9c/7klSEzmlSc5jx6ag9JFAoGBAKy+9Cuc6/D/j9fzjsEe
R4ZqGwO9EwDPWwzHUhULrHObXpeKx5gg2VlVznSlULlbU4EmD4iv8CLFz8ZNghx2
/eAFZQgF8sMPdCnzgDQKypP1gfOUbop/QzbWed/qUzzt3aCqaV2MhzrHuerLicPQ
yTrx4Tvw8GLSb/dzhHmhAKgF
-----END PRIVATE KEY-----`,
    }),
    databaseURL: "https://trustrecord-7ebd5-default-rtdb.europe-west1.firebasedatabase.app",
  });
}

// Writes to cached school lists clear the backend cache automatically.
const db = require('./cache').watchDatabase(admin.database());
const auth = admin.auth();

// Private school documents use the same Firebase Storage bucket configured by the client app.
// HR files remain private; downloads are issued as short-lived signed URLs.
function bucket() {
  return admin.storage().bucket('trustrecord-7ebd5.firebasestorage.app');
}

module.exports = { admin, db, auth, bucket };
